import { useEffect, useState, useMemo, useCallback, useRef } from 'react'
import {
  Search,
  Grid3X3,
  List,
  Loader2,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  RefreshCw,
  Gamepad2,
  X,
  Plus,
  Trash2,
  Tag,
  Heart,
  Download,
  CheckSquare,
  ChevronDown,
  CheckCircle,
  AlertTriangle,
  Film,
  SearchX,
  Star,
  type LucideIcon,
} from 'lucide-react'
import { ClipCard } from './ClipCard'
import { GameTagEditor } from '../GameTagEditor'
import { useThumbnails } from '../../hooks/useThumbnails'
import { useVideoMetadata, type VideoMetadata } from '../../hooks/useVideoMetadata'
import { useLibraryState } from '../../hooks/useLibraryState'
import { pictureCutMs } from '../../../main/clipCut'
import { clipVideoUrl } from '../../utils/media'
import type {
  ClipInfo,
  ClipMetadata,
  AudioTrackSetting,
  ExportDefaults,
} from '../../types/electron'

export interface LibraryProps {
  onOpenEditor: (clip: ClipInfo, metadata: VideoMetadata) => void
  onRegisterUpdate:
    | ((updateFn: (clipId: string, metadata: ClipMetadata) => void) => void)
    | undefined
  onRegisterNavigation?: (
    getAdjacentClip: (
      clipId: string,
      direction: 'previous' | 'next'
    ) => { clip: ClipInfo; metadata: VideoMetadata } | null
  ) => void
  hoverPreviewEnabled?: boolean
  isActive?: boolean
  exportDefaults?: ExportDefaults
  saveHotkey?: string
}

// Constants for virtualization
const DEFAULT_LIBRARY_WIDTH = 1200
const LIBRARY_HORIZONTAL_PADDING = 48
const GRID_CARD_INFO_HEIGHT = 112
const LIST_CARD_HEIGHT = 140
const GRID_GAP = 16
const LIST_GAP = 16
const OVERSCAN_ROWS = 2
const HOVER_PREVIEW_DELAY_MS = 160

const estimateGridRowHeight = (containerWidth: number, cols: number): number => {
  const safeWidth = containerWidth || DEFAULT_LIBRARY_WIDTH
  const contentWidth = Math.max(safeWidth - LIBRARY_HORIZONTAL_PADDING, 0)
  const totalGapWidth = GRID_GAP * Math.max(0, cols - 1)
  const cardWidth = cols > 0 ? Math.max((contentWidth - totalGapWidth) / cols, 0) : 0
  const thumbnailHeight = cardWidth * (9 / 16)
  return Math.ceil(thumbnailHeight + GRID_CARD_INFO_HEIGHT)
}

const findRowForOffset = (rowOffsets: number[], offset: number): number => {
  if (rowOffsets.length <= 1) {
    return 0
  }

  const clampedOffset = Math.max(0, offset)
  let low = 0
  let high = rowOffsets.length - 2

  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (rowOffsets[mid + 1] <= clampedOffset) {
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  return Math.min(Math.max(low, 0), rowOffsets.length - 2)
}

const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 Bytes'
  const k = 1024
  const sizes = ['Bytes', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`
}

// Building a date formatter is slow, and every card needs one while scrolling.
const cardDateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
})
const formatDate = (dateString: string): string => cardDateFormat.format(new Date(dateString))

// Parse date from filename like "2026-02-04_21-33-19.mp4", fallback to createdAt
const getClipDate = (clip: ClipInfo): number => {
  const match = clip.filename.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/)
  if (match) {
    const [, y, mo, d, h, mi, s] = match
    const parsed = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
    if (!isNaN(parsed.getTime())) {
      return parsed.getTime()
    }
  }
  return new Date(clip.createdAt).getTime()
}

const resolveAudioEnabled = (track?: AudioTrackSetting): boolean => {
  if (typeof track === 'boolean') return track
  return track?.enabled ?? true
}

const resolveAudioVolume = (track?: AudioTrackSetting): number => {
  if (typeof track === 'boolean') return 0.7
  return track?.muted ? 0 : (track?.volume ?? 0.7)
}

const EmptyState: React.FC<{
  icon: LucideIcon
  title: string
  tone?: 'neutral' | 'error'
  children: React.ReactNode
}> = ({ icon: Icon, title, tone = 'neutral', children }) => (
  <div className="flex h-full items-center justify-center">
    <div className="flex max-w-md flex-col items-center text-center text-sm text-text-secondary">
      <span
        className={`mb-4 grid h-14 w-14 place-items-center rounded-2xl ${
          tone === 'error'
            ? 'bg-red-500/10 text-red-400'
            : 'bg-accent-primary/10 text-accent-primary'
        }`}
      >
        <Icon className="h-7 w-7" />
      </span>
      <h3 className="mb-1.5 text-lg font-semibold text-text-primary">{title}</h3>
      {children}
    </div>
  </div>
)

export const Library: React.FC<LibraryProps> = ({
  onOpenEditor,
  onRegisterUpdate,
  onRegisterNavigation,
  hoverPreviewEnabled = true,
  isActive = true,
  exportDefaults,
  saveHotkey,
}) => {
  const defaultExportCodec = exportDefaults?.codec ?? 'av1'
  const defaultExportTargetSizeMB = exportDefaults?.targetSizeMB ?? 10
  const defaultExportFps = exportDefaults?.fps ?? 'original'
  const defaultExportResolution = exportDefaults?.resolution ?? 'original'
  const [clips, setClips] = useState<ClipInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [containerWidth, setContainerWidth] = useState(DEFAULT_LIBRARY_WIDTH)
  const [containerHeight, setContainerHeight] = useState(0)
  const [measuredRowHeights, setMeasuredRowHeights] = useState<Record<number, number>>({})
  const [editingGameClip, setEditingGameClip] = useState<ClipInfo | null>(null)
  const [selectedClipIds, setSelectedClipIds] = useState<Set<string>>(new Set())
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showTagModal, setShowTagModal] = useState(false)
  const [bulkTagMode, setBulkTagMode] = useState<'add' | 'remove'>('add')
  const [bulkTagValue, setBulkTagValue] = useState('')
  const [bulkActionMessage, setBulkActionMessage] = useState<string | null>(null)
  const [isBulkDeleting, setIsBulkDeleting] = useState(false)
  const [isBulkTagApplying, setIsBulkTagApplying] = useState(false)
  const [isBulkExporting, setIsBulkExporting] = useState(false)
  const [bulkExportProgress, setBulkExportProgress] = useState(0)
  const [bulkExportIndex, setBulkExportIndex] = useState(0)
  const [bulkExportTotal, setBulkExportTotal] = useState(0)
  const [bulkExportCurrent, setBulkExportCurrent] = useState<string | null>(null)
  const [bulkExportErrors, setBulkExportErrors] = useState<string[]>([])
  const [bulkTargetSizeMB, setBulkTargetSizeMB] = useState<number | 'original'>(
    defaultExportTargetSizeMB
  )
  const [bulkExportCodec, setBulkExportCodec] = useState<'h264' | 'av1'>(defaultExportCodec)
  const [bulkExportFps, setBulkExportFps] = useState<number | 'original'>(defaultExportFps)
  const [bulkExportResolution, setBulkExportResolution] = useState(defaultExportResolution)
  const [showExportSizeDropdown, setShowExportSizeDropdown] = useState(false)
  const [hoverPreviewClipId, setHoverPreviewClipId] = useState<string | null>(null)
  const hasLoadedRef = useRef(false)
  const clipsRef = useRef(clips)
  clipsRef.current = clips
  const bulkExportAbortRef = useRef(false)
  const hoverPreviewTimerRef = useRef<NodeJS.Timeout | null>(null)
  const pendingHoverPreviewClipIdRef = useRef<string | null>(null)
  const lastSelectedIndexRef = useRef<number | null>(null)
  const bulkMessageTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const rowResizeObserversRef = useRef<Map<number, ResizeObserver>>(new Map())
  const rowNodesRef = useRef<Map<number, HTMLDivElement>>(new Map())
  const rowOffsetsRef = useRef<number[]>([])
  const rowRefCallbacksRef = useRef<Map<number, (node: HTMLDivElement | null) => void>>(new Map())
  const [showGameModal, setShowGameModal] = useState(false)
  const [bulkGameMode, setBulkGameMode] = useState<'add' | 'remove'>('add')
  const [bulkGameValue, setBulkGameValue] = useState('')
  const [gamesList, setGamesList] = useState<string[]>([])
  const [gamesLoading, setGamesLoading] = useState(false)
  const [gameSearchQuery, setGameSearchQuery] = useState('')

  useEffect(() => {
    setBulkTargetSizeMB(defaultExportTargetSizeMB)
    setBulkExportCodec(defaultExportCodec)
    setBulkExportFps(defaultExportFps)
    setBulkExportResolution(defaultExportResolution)
  }, [defaultExportCodec, defaultExportFps, defaultExportResolution, defaultExportTargetSizeMB])

  // Use persistent state
  const {
    state: libraryState,
    scrollRef,
    isRestored,
    setSearchQuery,
    setViewMode,
    setSortBy,
    toggleSortDirection,
    setFilterBy,
    setShowFavoritesOnly,
    setSelectedTag,
    setSelectedGame,
    saveScrollPosition,
  } = useLibraryState()

  const { thumbnails, generateThumbnail } = useThumbnails()
  const { metadata, fetchMetadata, seedMetadata } = useVideoMetadata()

  const getClipMetadataOrFallback = useCallback(
    (clip: ClipInfo): VideoMetadata => {
      return (
        metadata[clip.id] || {
          duration: 0,
          width: 0,
          height: 0,
          fps: 0,
          bitrate: 0,
          size: clip.size,
          format: '',
          videoCodec: '',
          audioTracks: 0,
        }
      )
    },
    [metadata]
  )

  // Track filenames currently being processed to avoid re-processing on re-renders
  const processingFilesRef = useRef<Set<string>>(new Set())
  const refreshTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const selectedClips = useMemo(
    () => clips.filter(clip => selectedClipIds.has(clip.id)),
    [clips, selectedClipIds]
  )
  const selectedCount = selectedClipIds.size
  const selectionActive = selectedCount > 0

  const clearHoverPreviewTimer = useCallback(() => {
    if (hoverPreviewTimerRef.current) {
      clearTimeout(hoverPreviewTimerRef.current)
      hoverPreviewTimerRef.current = null
    }
    pendingHoverPreviewClipIdRef.current = null
  }, [])

  const stopHoverPreview = useCallback(
    (clipId?: string) => {
      if (clipId) {
        if (pendingHoverPreviewClipIdRef.current === clipId && hoverPreviewTimerRef.current) {
          clearTimeout(hoverPreviewTimerRef.current)
          hoverPreviewTimerRef.current = null
          pendingHoverPreviewClipIdRef.current = null
        }

        setHoverPreviewClipId(prev => (prev === clipId ? null : prev))
        return
      }

      clearHoverPreviewTimer()
      setHoverPreviewClipId(prev => (prev ? null : prev))
    },
    [clearHoverPreviewTimer]
  )

  // Cards are not rendered again just because this callback changed, so it reads the current state
  // from a ref. A card that changed behind the open editor would otherwise go on believing that
  // the library is hidden, and never show a preview again.
  const hoverPreviewStateRef = useRef({ allowed: false, activeClipId: hoverPreviewClipId })
  hoverPreviewStateRef.current = {
    allowed: hoverPreviewEnabled && isActive && !selectionActive,
    activeClipId: hoverPreviewClipId,
  }

  const requestHoverPreview = useCallback((clipId: string) => {
    const { allowed, activeClipId } = hoverPreviewStateRef.current
    if (!allowed || activeClipId === clipId || document.visibilityState === 'hidden') return

    if (hoverPreviewTimerRef.current) {
      clearTimeout(hoverPreviewTimerRef.current)
    }

    pendingHoverPreviewClipIdRef.current = clipId

    // Stop current preview immediately so only one decoder stays active.
    setHoverPreviewClipId(prev => (prev && prev !== clipId ? null : prev))

    hoverPreviewTimerRef.current = setTimeout(() => {
      const pendingClipId = pendingHoverPreviewClipIdRef.current
      hoverPreviewTimerRef.current = null
      pendingHoverPreviewClipIdRef.current = null

      if (!pendingClipId) {
        return
      }

      setHoverPreviewClipId(prev => (prev === pendingClipId ? prev : pendingClipId))
    }, HOVER_PREVIEW_DELAY_MS)
  }, [])

  useEffect(() => {
    if (!isActive) stopHoverPreview()
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') stopHoverPreview()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [isActive, stopHoverPreview])

  // Calculate responsive columns based on container width
  const getGridCols = (width: number): number => {
    if (width < 640) return 1
    if (width < 1024) return 2
    if (width < 1280) return 3
    return 4
  }

  // Load clips on mount
  useEffect(() => {
    if (isRestored) {
      loadClips()
    }

    const unsubscribeNew = window.electronAPI.on('clips:new', (data: unknown) => {
      const { filename, path } = data as { filename: string; path: string }

      // Skip if already processing this file
      if (processingFilesRef.current.has(filename)) {
        console.log(`[Library] Skipping duplicate processing for ${filename}`)
        return
      }

      // Mark as processing
      processingFilesRef.current.add(filename)

      // Immediately add placeholder to show something to the user
      const newClip: ClipInfo = {
        id: filename.replace('.mp4', ''),
        filename,
        path,
        size: 0,
        createdAt: new Date().toISOString(),
        modifiedAt: new Date().toISOString(),
        metadata: null,
      }
      setClips(prev => (prev.some(clip => clip.filename === filename) ? prev : [newClip, ...prev]))

      // The watcher waits for a stable file. Retry only when that clip is not ready.
      const refresh = async (attempt = 0) => {
        if (!processingFilesRef.current.has(filename)) return
        const ready = await refreshClipData(filename, true)
        if (!processingFilesRef.current.has(filename)) return
        if (ready || attempt >= 2) {
          processingFilesRef.current.delete(filename)
          refreshTimersRef.current.delete(filename)
          return
        }
        refreshTimersRef.current.set(
          filename,
          setTimeout(() => void refresh(attempt + 1), 1000)
        )
      }
      void refresh()
    })

    const unsubscribeRemoved = window.electronAPI.on('clips:removed', (data: unknown) => {
      const { filename } = data as { filename: string }
      setClips(prev => prev.filter(clip => clip.filename !== filename))
      // Clean up tracking when file is removed
      processingFilesRef.current.delete(filename)
      clearTimeout(refreshTimersRef.current.get(filename))
      refreshTimersRef.current.delete(filename)
    })

    // Listen for trim-in-place completion to refresh the clip in the list
    const unsubscribeTrimmed = window.electronAPI.on('clip:trimmed', (data: unknown) => {
      const { filename } = data as { filename: string }
      console.log(`[Library] Clip trimmed, refreshing: ${filename}`)
      // Use refreshClipData to reload clip info and regenerate thumbnail/metadata
      refreshClipData(filename, true).catch(error =>
        console.error('[Library] Failed to refresh trimmed clip:', error)
      )
    })

    return () => {
      refreshTimersRef.current.forEach(clearTimeout)
      refreshTimersRef.current.clear()
      processingFilesRef.current.clear()
      unsubscribeNew?.()
      unsubscribeRemoved?.()
      unsubscribeTrimmed?.()
    }
  }, [isRestored])

  // Poll infrequently as a safety net. The main-process watcher handles normal updates.
  useEffect(() => {
    if (!isRestored) return

    let refreshing = false
    let disposed = false
    const refresh = async () => {
      if (!isActive || document.visibilityState !== 'visible') return
      // The first load is already on its way.
      if (refreshing || !hasLoadedRef.current) return
      refreshing = true

      try {
        // Listing the folder is enough to see whether clips came or went. Reading every clip and
        // its metadata is only worth it when they did.
        const paths = await window.electronAPI.getClipPaths().catch(() => null)
        if (disposed) return
        const known = new Set(clipsRef.current.map(clip => clip.path))
        if (paths?.length === known.size && paths.every(path => known.has(path))) return

        const freshList = await window.electronAPI.getClipsList()
        if (disposed) return
        seedMetadata(freshList)
        setClips(freshList)
      } catch {
        // Silently ignore - this is just a fallback
      } finally {
        refreshing = false
      }
    }

    // Catch up immediately after settings, editing, or time spent minimized.
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    const interval = setInterval(refresh, 30000)

    return () => {
      disposed = true
      clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [isRestored, isActive, seedMetadata])

  // Refresh data for a specific clip
  const refreshClipData = useCallback(
    async (filename: string, force = false) => {
      try {
        const updatedClip = await window.electronAPI.getClip(filename.replace(/\.mp4$/, ''))

        if (updatedClip) {
          // Update the clip in state with real data
          setClips(prev => prev.map(clip => (clip.filename === filename ? updatedClip : clip)))

          // Trigger thumbnail generation
          if (updatedClip.path && updatedClip.size > 0) {
            console.log(`[Library] Generating thumbnail for ${filename}...`)
            const cutMs = pictureCutMs(updatedClip.metadata)
            generateThumbnail(updatedClip.id, updatedClip.path, cutMs, force)
              .then(() => console.log(`[Library] Thumbnail generated for ${filename}`))
              .catch(err =>
                console.error(`[Library] Failed to generate thumbnail for ${filename}:`, err)
              )

            // Fetch video metadata (duration, resolution, etc.)
            console.log(`[Library] Fetching metadata for ${filename}...`)
            fetchMetadata(updatedClip.id, updatedClip.path, force)
              .then(() => console.log(`[Library] Metadata fetched for ${filename}`))
              .catch(err =>
                console.error(`[Library] Failed to fetch metadata for ${filename}:`, err)
              )
          }
          return updatedClip.size > 0
        }
        return false
      } catch (err) {
        console.error(`[Library] Failed to refresh clip data for ${filename}:`, err)
        return false
      }
    },
    [generateThumbnail, fetchMetadata]
  )

  const loadClips = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)
      const clipList = await window.electronAPI.getClipsList()
      seedMetadata(clipList)
      setClips(clipList)
    } catch (err) {
      setError('Failed to load clips. Make sure the clips folder exists.')
      console.error(err)
    } finally {
      hasLoadedRef.current = true
      setLoading(false)
    }
  }, [seedMetadata])

  // Handle metadata updates from Editor (real-time updates!) - defined first
  const handleMetadataUpdate = useCallback(
    (clipId: string, newMetadata: ClipMetadata) => {
      setClips(prev =>
        prev.map(clip =>
          clip.id === clipId ? { ...clip, metadata: { ...clip.metadata, ...newMetadata } } : clip
        )
      )
      // Have the picture of a moved cut ready before the library is shown again.
      const path = clipsRef.current.find(clip => clip.id === clipId)?.path
      if (path) void generateThumbnail(clipId, path, pictureCutMs(newMetadata))
    },
    [generateThumbnail]
  )

  // Handle editing game tag
  const handleEditGame = useCallback((clip: ClipInfo) => {
    setEditingGameClip(clip)
  }, [])

  // Handle saving game tag
  const handleSaveGame = useCallback(
    async (game: string | null) => {
      if (!editingGameClip) return

      try {
        const newMetadata: ClipMetadata = {
          ...(editingGameClip.metadata ?? {}),
          game: game || undefined,
        }

        // Save to backend
        await window.electronAPI.saveClipMetadata(editingGameClip.id, newMetadata)

        // Update local state
        setClips(prev =>
          prev.map(clip =>
            clip.id === editingGameClip.id ? { ...clip, metadata: newMetadata } : clip
          )
        )
      } catch (error) {
        console.error('[Library] Failed to update game tag:', error)
      }

      setEditingGameClip(null)
    },
    [editingGameClip]
  )

  // Register update function with parent App (runs after handleMetadataUpdate is defined)
  useEffect(() => {
    if (onRegisterUpdate) {
      onRegisterUpdate(handleMetadataUpdate)
    }
  }, [onRegisterUpdate, handleMetadataUpdate])

  // Extract all unique tags from clips with counts
  const tagCounts = useMemo(() => {
    const counts: { [tag: string]: number } = {}
    clips.forEach(clip => {
      clip.metadata?.tags?.forEach(tag => {
        counts[tag] = (counts[tag] || 0) + 1
      })
    })
    return counts
  }, [clips])

  const allTags = useMemo(() => {
    return Object.keys(tagCounts).sort()
  }, [tagCounts])

  const selectedTags = useMemo(() => {
    const tags = new Set<string>()
    selectedClips.forEach(clip => {
      clip.metadata?.tags?.forEach(tag => tags.add(tag))
    })
    return Array.from(tags).sort()
  }, [selectedClips])

  // Extract all unique games from clips with counts
  // ONLY counts games from actual metadata tags (backend detection or user tagging)
  // Does NOT use filename extraction for filtering - filename is just for display
  const gameCounts = useMemo(() => {
    const counts: { [game: string]: number } = {}
    clips.forEach(clip => {
      // Only use metadata.game - never extract from filename for filter
      const game = clip.metadata?.game
      if (game) {
        counts[game] = (counts[game] || 0) + 1
      }
    })
    return counts
  }, [clips])

  const allGames = useMemo(() => {
    return Object.keys(gameCounts).sort()
  }, [gameCounts])

  const selectedGames = useMemo(() => {
    const games = new Set<string>()
    selectedClips.forEach(clip => {
      if (clip.metadata?.game) {
        games.add(clip.metadata.game)
      }
    })
    return Array.from(games).sort()
  }, [selectedClips])

  const filteredGamesList = useMemo(() => {
    if (!gameSearchQuery.trim()) {
      return gamesList
    }
    const query = gameSearchQuery.toLowerCase()
    return gamesList.filter(game => game.toLowerCase().includes(query))
  }, [gameSearchQuery, gamesList])

  const filteredAndSortedClips = useMemo(() => {
    let result = clips.filter(clip =>
      clip.filename.toLowerCase().includes(libraryState.searchQuery.toLowerCase())
    )

    if (libraryState.showFavoritesOnly) {
      result = result.filter(clip => clip.metadata?.favorite)
    }

    // Filter by selected tag
    if (libraryState.selectedTag) {
      result = result.filter(clip => clip.metadata?.tags?.includes(libraryState.selectedTag!))
    }

    // Filter by selected game
    if (libraryState.selectedGame) {
      result = result.filter(clip => clip.metadata?.game === libraryState.selectedGame)
    }

    const dates =
      libraryState.sortBy === 'date'
        ? new Map(result.map(clip => [clip.id, getClipDate(clip)]))
        : null

    result.sort((a, b) => {
      let comparison = 0
      switch (libraryState.sortBy) {
        case 'date':
          comparison = (dates?.get(b.id) ?? 0) - (dates?.get(a.id) ?? 0)
          break
        case 'size':
          comparison = b.size - a.size
          break
        case 'name':
          comparison = a.filename.localeCompare(b.filename)
          break
        case 'favorite': {
          const aFav = a.metadata?.favorite ? 1 : 0
          const bFav = b.metadata?.favorite ? 1 : 0
          comparison = bFav - aFav
          break
        }
      }
      // Reverse if ascending
      return libraryState.sortDirection === 'asc' ? -comparison : comparison
    })

    return result
  }, [
    clips,
    libraryState.searchQuery,
    libraryState.sortBy,
    libraryState.sortDirection,
    libraryState.filterBy,
    libraryState.showFavoritesOnly,
    libraryState.selectedTag,
    libraryState.selectedGame,
  ])

  useEffect(() => {
    if (!onRegisterNavigation) {
      return
    }

    onRegisterNavigation((clipId, direction) => {
      const currentIndex = filteredAndSortedClips.findIndex(clip => clip.id === clipId)

      if (currentIndex === -1) {
        return null
      }

      const adjacentIndex = direction === 'next' ? currentIndex + 1 : currentIndex - 1

      if (adjacentIndex < 0 || adjacentIndex >= filteredAndSortedClips.length) {
        return null
      }

      const adjacentClip = filteredAndSortedClips[adjacentIndex]
      return {
        clip: adjacentClip,
        metadata: getClipMetadataOrFallback(adjacentClip),
      }
    })
  }, [filteredAndSortedClips, getClipMetadataOrFallback, onRegisterNavigation])

  const clearSelection = useCallback(() => {
    setSelectedClipIds(new Set())
    lastSelectedIndexRef.current = null
  }, [])

  const selectAllVisible = useCallback(() => {
    if (filteredAndSortedClips.length === 0) {
      return
    }
    setSelectedClipIds(new Set(filteredAndSortedClips.map(clip => clip.id)))
    lastSelectedIndexRef.current = filteredAndSortedClips.length - 1
  }, [filteredAndSortedClips])

  const applySelection = useCallback(
    (
      clipId: string,
      index: number,
      options: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; forceToggle?: boolean }
    ) => {
      setSelectedClipIds(prev => {
        const next = new Set(prev)
        const hasModifier = options.ctrlKey || options.metaKey
        const hasExisting = next.size > 0

        if (options.shiftKey && lastSelectedIndexRef.current !== null) {
          const start = Math.min(lastSelectedIndexRef.current, index)
          const end = Math.max(lastSelectedIndexRef.current, index)
          const rangeIds = filteredAndSortedClips.slice(start, end + 1).map(clip => clip.id)
          if (!hasModifier) {
            next.clear()
          }
          rangeIds.forEach(id => next.add(id))
        } else if (options.forceToggle || hasModifier || hasExisting) {
          if (next.has(clipId)) {
            next.delete(clipId)
          } else {
            next.add(clipId)
          }
        } else {
          next.clear()
          next.add(clipId)
        }

        return next
      })

      lastSelectedIndexRef.current = index
    },
    [filteredAndSortedClips]
  )

  const handleCardClick = useCallback(
    async (clip: ClipInfo, index: number, event: React.MouseEvent<HTMLDivElement>) => {
      stopHoverPreview()

      const hasModifier = event.ctrlKey || event.metaKey || event.shiftKey
      if (selectionActive || hasModifier) {
        applySelection(clip.id, index, {
          shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
        })
        return
      }

      const resolvedMetadata =
        metadata[clip.id] ||
        (await fetchMetadata(clip.id, clip.path)) ||
        getClipMetadataOrFallback(clip)
      onOpenEditor(clip, resolvedMetadata)
    },
    [
      applySelection,
      fetchMetadata,
      getClipMetadataOrFallback,
      metadata,
      onOpenEditor,
      selectionActive,
      stopHoverPreview,
    ]
  )

  const handleToggleSelect = useCallback(
    (clip: ClipInfo, index: number, event: React.MouseEvent<HTMLButtonElement>) => {
      stopHoverPreview(clip.id)
      applySelection(clip.id, index, {
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        forceToggle: true,
      })
    },
    [applySelection, stopHoverPreview]
  )

  useEffect(() => {
    if (filteredAndSortedClips.length === 0) {
      if (selectedClipIds.size > 0) {
        clearSelection()
      }
      return
    }

    const allowedIds = new Set(filteredAndSortedClips.map(clip => clip.id))
    setSelectedClipIds(prev => {
      const next = new Set(Array.from(prev).filter(id => allowedIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [clearSelection, filteredAndSortedClips, selectedClipIds.size])

  useEffect(() => {
    if (!hoverPreviewClipId) {
      return
    }

    const clipStillVisible = filteredAndSortedClips.some(clip => clip.id === hoverPreviewClipId)
    if (!clipStillVisible) {
      setHoverPreviewClipId(null)
    }
  }, [filteredAndSortedClips, hoverPreviewClipId])

  useEffect(() => {
    if (selectionActive) {
      stopHoverPreview()
    }
  }, [selectionActive, stopHoverPreview])

  useEffect(() => {
    if (!hoverPreviewEnabled) {
      stopHoverPreview()
    }
  }, [hoverPreviewEnabled, stopHoverPreview])

  useEffect(() => {
    const scrollElement = scrollRef.current
    if (!scrollElement) {
      return
    }

    const handlePointerLeave = () => {
      stopHoverPreview()
    }

    scrollElement.addEventListener('pointerleave', handlePointerLeave)

    return () => {
      scrollElement.removeEventListener('pointerleave', handlePointerLeave)
    }
  }, [scrollRef, stopHoverPreview])

  useEffect(() => {
    return () => {
      clearHoverPreviewTimer()
    }
  }, [clearHoverPreviewTimer])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const isTypingField =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

      if (isTypingField) {
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        selectAllVisible()
      }

      if (event.key === 'Escape' && selectedClipIds.size > 0) {
        event.preventDefault()
        clearSelection()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [clearSelection, selectAllVisible, selectedClipIds.size])

  const showBulkMessage = useCallback((message: string) => {
    setBulkActionMessage(message)
    if (bulkMessageTimeoutRef.current) {
      clearTimeout(bulkMessageTimeoutRef.current)
    }
    bulkMessageTimeoutRef.current = setTimeout(() => {
      setBulkActionMessage(null)
    }, 3000)
  }, [])

  useEffect(() => {
    return () => {
      if (bulkMessageTimeoutRef.current) {
        clearTimeout(bulkMessageTimeoutRef.current)
      }
    }
  }, [])

  const handleBulkFavoriteToggle = useCallback(async () => {
    if (selectedClips.length === 0) return

    const allFavorite = selectedClips.every(clip => clip.metadata?.favorite)
    const nextFavorite = !allFavorite
    const updatedMetadata = new Map<string, ClipMetadata>()
    const failed: string[] = []

    for (const clip of selectedClips) {
      const newMetadata: ClipMetadata = {
        ...(clip.metadata ?? {}),
        favorite: nextFavorite,
      }
      try {
        await window.electronAPI.saveClipMetadata(clip.id, newMetadata)
        updatedMetadata.set(clip.id, newMetadata)
      } catch (error) {
        console.error('[Library] Failed to update favorite:', error)
        failed.push(clip.filename)
      }
    }

    if (updatedMetadata.size > 0) {
      setClips(prev =>
        prev.map(clip => {
          const updated = updatedMetadata.get(clip.id)
          return updated ? { ...clip, metadata: updated } : clip
        })
      )
    }

    if (failed.length > 0) {
      showBulkMessage(`Failed to update ${failed.length} clips`)
    } else {
      showBulkMessage(nextFavorite ? 'Marked as favorite' : 'Removed from favorites')
    }
    clearSelection()
  }, [clearSelection, selectedClips, showBulkMessage])

  const loadGamesList = useCallback(async () => {
    if (gamesLoading || gamesList.length > 0) {
      return
    }
    setGamesLoading(true)
    try {
      const result = await window.electronAPI.getGamesDatabase()
      if (result?.success && result.data?.games) {
        const names = result.data.games.map(game => game.name).filter(Boolean)
        names.sort((a, b) => a.localeCompare(b))
        setGamesList(names)
      }
    } catch (error) {
      console.error('[Library] Failed to load games list:', error)
    } finally {
      setGamesLoading(false)
    }
  }, [gamesLoading, gamesList.length])

  const applyBulkTags = useCallback(async () => {
    const tagValue = bulkTagValue.trim()
    if (!tagValue || selectedClips.length === 0) {
      return
    }

    setIsBulkTagApplying(true)
    const updatedMetadata = new Map<string, ClipMetadata>()
    const failed: string[] = []

    for (const clip of selectedClips) {
      const existingTags = clip.metadata?.tags ? [...clip.metadata.tags] : []
      let nextTags = existingTags
      if (bulkTagMode === 'add') {
        if (!existingTags.includes(tagValue)) {
          nextTags = [...existingTags, tagValue]
        }
      } else {
        nextTags = existingTags.filter(tag => tag !== tagValue)
      }

      const newMetadata: ClipMetadata = {
        ...(clip.metadata ?? {}),
        tags: nextTags,
      }

      try {
        await window.electronAPI.saveClipMetadata(clip.id, newMetadata)
        updatedMetadata.set(clip.id, newMetadata)
      } catch (error) {
        console.error('[Library] Failed to update tags:', error)
        failed.push(clip.filename)
      }
    }

    if (updatedMetadata.size > 0) {
      setClips(prev =>
        prev.map(clip => {
          const updated = updatedMetadata.get(clip.id)
          return updated ? { ...clip, metadata: updated } : clip
        })
      )
    }

    setIsBulkTagApplying(false)
    setShowTagModal(false)
    setBulkTagValue('')

    if (failed.length > 0) {
      showBulkMessage(`Failed to update ${failed.length} clips`)
    } else {
      showBulkMessage(
        bulkTagMode === 'add' ? 'Tag added to selection' : 'Tag removed from selection'
      )
    }
    clearSelection()
  }, [bulkTagMode, bulkTagValue, clearSelection, selectedClips, showBulkMessage])

  const applyBulkGame = useCallback(async () => {
    if (selectedClips.length === 0) {
      return
    }

    const gameValue = bulkGameValue.trim()
    if (!gameValue) {
      return
    }

    const updatedMetadata = new Map<string, ClipMetadata>()
    const failed: string[] = []

    for (const clip of selectedClips) {
      let nextGame = clip.metadata?.game

      if (bulkGameMode === 'add') {
        nextGame = gameValue
      } else if (bulkGameMode === 'remove') {
        if (clip.metadata?.game === gameValue) {
          nextGame = undefined
        }
      }

      const newMetadata: ClipMetadata = {
        ...(clip.metadata ?? {}),
        game: nextGame,
      }

      try {
        await window.electronAPI.saveClipMetadata(clip.id, newMetadata)
        updatedMetadata.set(clip.id, newMetadata)
      } catch (error) {
        console.error('[Library] Failed to update game tag:', error)
        failed.push(clip.filename)
      }
    }

    if (updatedMetadata.size > 0) {
      setClips(prev =>
        prev.map(clip => {
          const updated = updatedMetadata.get(clip.id)
          return updated ? { ...clip, metadata: updated } : clip
        })
      )
    }

    setShowGameModal(false)
    setBulkGameValue('')
    setGameSearchQuery('')

    if (failed.length > 0) {
      showBulkMessage(`Failed to update ${failed.length} clips`)
    } else {
      showBulkMessage(
        bulkGameMode === 'add' ? 'Game tag added to selection' : 'Game tag removed from selection'
      )
    }
    clearSelection()
  }, [bulkGameMode, bulkGameValue, clearSelection, selectedClips, showBulkMessage])

  const handleBulkDelete = useCallback(async () => {
    if (selectedClips.length === 0) return

    stopHoverPreview()
    setIsBulkDeleting(true)
    const deletedIds = new Set<string>()
    const failed: string[] = []

    for (const clip of selectedClips) {
      try {
        const result = await window.electronAPI.deleteClip(clip.id)
        if (result?.success) {
          deletedIds.add(clip.id)
        } else {
          failed.push(clip.filename)
        }
      } catch (error) {
        console.error('[Library] Failed to delete clip:', error)
        failed.push(clip.filename)
      }
    }

    if (deletedIds.size > 0) {
      setClips(prev => prev.filter(clip => !deletedIds.has(clip.id)))
    }

    setIsBulkDeleting(false)
    setShowDeleteConfirm(false)
    clearSelection()

    if (failed.length > 0) {
      showBulkMessage(`Failed to delete ${failed.length} clips`)
    } else {
      showBulkMessage('Deleted selected clips')
    }
  }, [clearSelection, selectedClips, showBulkMessage, stopHoverPreview])

  const handleBulkExport = useCallback(async () => {
    if (selectedClips.length === 0) return

    setIsBulkExporting(true)
    setBulkExportErrors([])
    setBulkExportProgress(0)
    setBulkExportIndex(0)
    setBulkExportTotal(selectedClips.length)
    bulkExportAbortRef.current = false

    const failures: string[] = []
    let notice: string | undefined

    for (let i = 0; i < selectedClips.length; i += 1) {
      if (bulkExportAbortRef.current) {
        break
      }

      const clip = selectedClips[i]
      setBulkExportIndex(i + 1)
      setBulkExportCurrent(clip.filename)
      setBulkExportProgress(0)

      let clipMetadata = metadata[clip.id]
      if (!clipMetadata) {
        try {
          clipMetadata = await fetchMetadata(clip.id, clip.path)
        } catch (error) {
          console.error('[Library] Failed to fetch metadata for export:', error)
          failures.push(`${clip.filename} (metadata unavailable)`)
          continue
        }
      }

      if (!clipMetadata) {
        failures.push(`${clip.filename} (metadata unavailable)`)
        continue
      }

      const trimStart = clip.metadata?.trim?.start ?? 0
      const trimEndDefault = clip.metadata?.trim?.end ?? clipMetadata.duration
      const trimEnd = Math.max(trimEndDefault, trimStart + 0.01)
      const audioTrack1 = resolveAudioEnabled(clip.metadata?.audio?.track1)
      const audioTrack2 = resolveAudioEnabled(clip.metadata?.audio?.track2)

      const baseFilename = clip.filename.replace('.mp4', '')
      // Avoid punctuation-group regexes that Tailwind can mistake for class syntax.
      const timestamp = new Date()
        .toISOString()
        .split('-')
        .join('')
        .split(':')
        .join('')
        .replace('.', '')
        .slice(0, 15)
      const exportFilename = `${baseFilename}_export_${timestamp}.mp4`

      const savedTracks = clip.metadata?.audio?.tracks
      const bulkAudioTracks =
        Array.isArray(savedTracks) && savedTracks.length > 2
          ? (() => {
              const hasPerAppAudio = savedTracks.some(
                t => (t.role === 'game' || t.role === 'custom') && t.hasAudio !== false
              )
              const mode =
                clip.metadata?.audio?.mode === 'system-backup' || !hasPerAppAudio
                  ? 'system-backup'
                  : 'per-app'
              return savedTracks.map(t => {
                const modeAllows =
                  t.role === 'microphone'
                    ? true
                    : t.role === 'system-backup'
                      ? mode === 'system-backup'
                      : mode === 'per-app' && t.hasAudio !== false
                return {
                  index: t.index,
                  enabled: modeAllows && t.enabled && !t.muted,
                  volume: t.muted ? 0 : (t.volume ?? 1),
                }
              })
            })()
          : undefined

      try {
        const result = await window.electronAPI.editor.exportClip({
          clipPath: clip.path,
          exportFilename,
          trimStart,
          trimEnd,
          audioTrack1,
          audioTrack2,
          audioTrack1Volume: resolveAudioVolume(clip.metadata?.audio?.track1),
          audioTrack2Volume: resolveAudioVolume(clip.metadata?.audio?.track2),
          audioTracks: bulkAudioTracks,
          targetSizeMB: bulkTargetSizeMB,
          exportCodec: bulkExportCodec,
          exportFps: bulkExportFps !== 'original' ? bulkExportFps : undefined,
          exportResolution: bulkExportResolution !== 'original' ? bulkExportResolution : undefined,
        })

        if (!result.success) {
          failures.push(`${clip.filename} (${result.error || 'export failed'})`)
        }
        notice = result.notice ?? notice
      } catch (error) {
        console.error('[Library] Failed to export clip:', error)
        failures.push(`${clip.filename} (export failed)`)
      }
    }

    setIsBulkExporting(false)
    setBulkExportProgress(0)
    setBulkExportCurrent(null)
    setBulkExportIndex(0)
    setBulkExportTotal(0)
    setBulkExportErrors(failures)

    if (bulkExportAbortRef.current) {
      showBulkMessage('Export stopped')
    } else if (failures.length > 0) {
      showBulkMessage(`Export completed with ${failures.length} errors`)
    } else {
      showBulkMessage(notice ? `Export completed. ${notice}` : 'Export completed')
    }
    bulkExportAbortRef.current = false
    clearSelection()
  }, [
    bulkExportCodec,
    bulkExportFps,
    bulkExportResolution,
    bulkTargetSizeMB,
    clearSelection,
    fetchMetadata,
    metadata,
    selectedClips,
    showBulkMessage,
  ])

  const handleCancelExport = useCallback(() => {
    if (isBulkExporting) {
      bulkExportAbortRef.current = true
      showBulkMessage('Stopping export after current clip...')
    }
  }, [isBulkExporting, showBulkMessage])

  useEffect(() => {
    if (!isBulkExporting) {
      return
    }

    const unsubscribe = window.electronAPI.on('export:progress', (data: unknown) => {
      const payload = data as { percent?: number }
      if (typeof payload.percent === 'number') {
        setBulkExportProgress(payload.percent)
      }
    })

    return () => {
      unsubscribe?.()
    }
  }, [isBulkExporting])

  useEffect(() => {
    if (showGameModal) {
      void loadGamesList()
    }
  }, [loadGamesList, showGameModal])

  useEffect(() => {
    if (!selectionActive && showExportSizeDropdown) {
      setShowExportSizeDropdown(false)
    }
  }, [selectionActive, showExportSizeDropdown])

  useEffect(() => {
    return () => {
      rowResizeObserversRef.current.forEach(observer => observer.disconnect())
      rowResizeObserversRef.current.clear()
      rowNodesRef.current.clear()
      rowRefCallbacksRef.current.clear()
    }
  }, [])

  const updateMeasuredRowHeight = useCallback((rowIndex: number, height: number) => {
    const nextHeight = Math.ceil(height)
    setMeasuredRowHeights(prev => {
      if (prev[rowIndex] === nextHeight) {
        return prev
      }
      return { ...prev, [rowIndex]: nextHeight }
    })
  }, [])

  const observeRow = useCallback(
    (rowIndex: number, node: HTMLDivElement | null) => {
      const previousNode = rowNodesRef.current.get(rowIndex)
      if (previousNode === node) {
        return
      }

      const existingObserver = rowResizeObserversRef.current.get(rowIndex)
      if (existingObserver) {
        existingObserver.disconnect()
        rowResizeObserversRef.current.delete(rowIndex)
      }

      if (!node) {
        rowNodesRef.current.delete(rowIndex)
        return
      }

      rowNodesRef.current.set(rowIndex, node)

      const measure = () => {
        updateMeasuredRowHeight(rowIndex, node.getBoundingClientRect().height)
      }

      measure()

      const observer = new ResizeObserver(() => {
        measure()
      })
      observer.observe(node)
      rowResizeObserversRef.current.set(rowIndex, observer)
    },
    [updateMeasuredRowHeight]
  )

  const getRowRefCallback = useCallback(
    (rowIndex: number) => {
      const existingCallback = rowRefCallbacksRef.current.get(rowIndex)
      if (existingCallback) {
        return existingCallback
      }

      const callback = (node: HTMLDivElement | null) => {
        observeRow(rowIndex, node)
      }

      rowRefCallbacksRef.current.set(rowIndex, callback)
      return callback
    },
    [observeRow]
  )

  // Update container size and handle scroll
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return

    const updateSize = () => {
      const nextWidth = container.clientWidth || DEFAULT_LIBRARY_WIDTH
      const nextHeight = container.clientHeight

      setContainerWidth(prev => (prev === nextWidth ? prev : nextWidth))
      setContainerHeight(prev => (prev === nextHeight ? prev : nextHeight))
    }

    updateSize()

    const observer = new ResizeObserver(() => {
      updateSize()
    })
    observer.observe(container)

    return () => observer.disconnect()
  }, [scrollRef])

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const { scrollTop: newScrollTop, clientHeight } = e.currentTarget
      stopHoverPreview()
      saveScrollPosition()
      // The browser scrolls on its own. Render only when other rows come into view.
      const offsets = rowOffsetsRef.current
      const sameRows = (a: number, b: number) =>
        findRowForOffset(offsets, a) === findRowForOffset(offsets, b)
      setScrollTop(prev =>
        sameRows(prev, newScrollTop) && sameRows(prev + clientHeight, newScrollTop + clientHeight)
          ? prev
          : newScrollTop
      )
    },
    [saveScrollPosition, stopHoverPreview]
  )

  // Calculate visible range for virtualization
  const isGrid = libraryState.viewMode === 'grid'
  const rowGap = isGrid ? GRID_GAP : LIST_GAP
  const cols = isGrid ? getGridCols(containerWidth) : 1
  const totalRows = Math.ceil(filteredAndSortedClips.length / cols)
  const estimatedRowHeight = isGrid ? estimateGridRowHeight(containerWidth, cols) : LIST_CARD_HEIGHT
  const averageMeasuredRowHeight = useMemo(() => {
    const values = Object.values(measuredRowHeights)
    if (values.length === 0) {
      return null
    }

    return Math.round(values.reduce((sum, height) => sum + height, 0) / values.length)
  }, [measuredRowHeights])

  const rowOffsets = useMemo(() => {
    const offsets = new Array<number>(totalRows + 1).fill(0)

    for (let rowIndex = 0; rowIndex < totalRows; rowIndex++) {
      const estimatedExtent = estimatedRowHeight + (rowIndex < totalRows - 1 ? rowGap : 0)
      const rowHeight = measuredRowHeights[rowIndex] ?? averageMeasuredRowHeight ?? estimatedExtent
      offsets[rowIndex + 1] = offsets[rowIndex] + rowHeight
    }

    return offsets
  }, [averageMeasuredRowHeight, estimatedRowHeight, measuredRowHeights, rowGap, totalRows])
  const totalHeight = rowOffsets[totalRows] ?? 0
  rowOffsetsRef.current = rowOffsets

  // Row positions moved (resize, filter, measured heights): the offset skipped above matters again.
  useEffect(() => {
    if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop)
  }, [rowOffsets, scrollRef])

  // Calculate which rows are visible
  const visibleStartRow =
    totalRows === 0 ? 0 : Math.max(0, findRowForOffset(rowOffsets, scrollTop) - OVERSCAN_ROWS)
  const visibleEndRow =
    totalRows === 0
      ? 0
      : Math.min(
          totalRows,
          findRowForOffset(rowOffsets, scrollTop + containerHeight) + 1 + OVERSCAN_ROWS
        )
  const visibleStartIndex = visibleStartRow * cols
  const visibleEndIndex = Math.min(filteredAndSortedClips.length, visibleEndRow * cols)
  const topSpacerHeight = rowOffsets[visibleStartRow] ?? 0
  const bottomSpacerHeight = Math.max(0, totalHeight - (rowOffsets[visibleEndRow] ?? totalHeight))
  const visibleRows = useMemo(() => {
    const rows: Array<{ rowIndex: number; clips: ClipInfo[] }> = []

    for (let rowIndex = visibleStartRow; rowIndex < visibleEndRow; rowIndex++) {
      const startIndex = rowIndex * cols
      rows.push({
        rowIndex,
        clips: filteredAndSortedClips.slice(
          startIndex,
          Math.min(visibleEndIndex, startIndex + cols)
        ),
      })
    }

    return rows
  }, [cols, filteredAndSortedClips, visibleEndIndex, visibleEndRow, visibleStartRow])

  const rowCompositionKey = useMemo(
    () =>
      [libraryState.viewMode, cols, filteredAndSortedClips.map(clip => clip.id).join('|')].join(
        '::'
      ),
    [cols, filteredAndSortedClips, libraryState.viewMode]
  )

  useEffect(() => {
    setMeasuredRowHeights({})
    rowResizeObserversRef.current.forEach(observer => observer.disconnect())
    rowResizeObserversRef.current.clear()
    rowNodesRef.current.clear()
  }, [rowCompositionKey])

  useEffect(() => {
    if (!hoverPreviewClipId) {
      return
    }

    const isRendered = filteredAndSortedClips
      .slice(visibleStartIndex, visibleEndIndex)
      .some(clip => clip.id === hoverPreviewClipId)
    if (!isRendered) {
      setHoverPreviewClipId(null)
    }
  }, [filteredAndSortedClips, hoverPreviewClipId, visibleStartIndex, visibleEndIndex])

  const hasListFilter = Boolean(
    libraryState.showFavoritesOnly || libraryState.selectedTag || libraryState.selectedGame
  )
  const onlyFavoritesFilter =
    libraryState.showFavoritesOnly &&
    !libraryState.searchQuery &&
    !libraryState.selectedTag &&
    !libraryState.selectedGame
  const clearFilters = () => {
    setSearchQuery('')
    setFilterBy('all')
    setShowFavoritesOnly(false)
    setSelectedTag(null)
    setSelectedGame(null)
  }

  return (
    <div className="flex h-full w-full flex-col bg-background-primary">
      {/* Toolbar */}
      <div className="flex h-16 shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-4">
          <h2 className="text-xl font-semibold text-text-primary">
            {libraryState.selectedGame
              ? libraryState.selectedGame
              : libraryState.selectedTag
                ? `Tag: ${libraryState.selectedTag}`
                : libraryState.filterBy === 'favorites' || libraryState.showFavoritesOnly
                  ? 'Favorites'
                  : 'All Clips'}
          </h2>
          {!(loading && clips.length === 0) && (
            <span className="text-sm text-text-muted">
              {filteredAndSortedClips.length}{' '}
              {filteredAndSortedClips.length === 1 ? 'clip' : 'clips'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3">
          {/* Search */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
            <input
              type="text"
              placeholder="Search clips..."
              value={libraryState.searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="input h-10 w-64 py-0 pl-10 text-sm"
            />
          </div>

          {/* Sort Dropdown + Direction */}
          <div className="flex items-center gap-2">
            <div className="relative">
              <select
                value={libraryState.sortBy}
                onChange={e => setSortBy(e.target.value as 'date' | 'size' | 'name' | 'favorite')}
                className="input h-10 cursor-pointer appearance-none bg-background-secondary py-0 pl-4 pr-10 text-sm"
              >
                <option value="date">Sort by Date</option>
                <option value="size">Sort by Size</option>
                <option value="name">Sort by Name</option>
                <option value="favorite">Sort by Favorite</option>
              </select>
              <ArrowUpDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
            </div>
            <button
              onClick={toggleSortDirection}
              className="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-background-secondary text-text-muted transition-all hover:bg-background-tertiary hover:text-text-primary"
              title={libraryState.sortDirection === 'desc' ? 'Sort ascending' : 'Sort descending'}
            >
              {libraryState.sortDirection === 'desc' ? (
                <ArrowDown className="h-4 w-4" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </button>
          </div>

          {/* View Toggle */}
          <div className="flex h-10 items-center rounded-lg border border-border bg-background-secondary px-[3px]">
            <button
              onClick={() => setViewMode('grid')}
              className={`rounded-md p-2 transition-all ${
                libraryState.viewMode === 'grid'
                  ? 'bg-accent-primary text-background-primary'
                  : 'text-text-muted hover:text-text-primary'
              }`}
            >
              <Grid3X3 className="h-4 w-4" />
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`rounded-md p-2 transition-all ${
                libraryState.viewMode === 'list'
                  ? 'bg-accent-primary text-background-primary'
                  : 'text-text-muted hover:text-text-primary'
              }`}
            >
              <List className="h-4 w-4" />
            </button>
          </div>

          {/* Refresh Button */}
          <button
            onClick={loadClips}
            disabled={loading}
            className="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-background-secondary text-text-muted transition-all hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
            title="Refresh clips list"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Selection Toolbar */}
      {selectionActive && (
        <div className="flex shrink-0 flex-col border-b border-border bg-background-secondary/60">
          <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-2">
            <div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-sm text-text-primary xl:gap-3">
              <span className="font-medium">{selectedCount} selected</span>
              <button
                type="button"
                onClick={selectAllVisible}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1 text-xs text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
              >
                <CheckSquare className="hidden h-3 w-3 xl:block" />
                Select all
              </button>
              <button
                type="button"
                onClick={clearSelection}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1 text-xs text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
              >
                <X className="hidden h-3 w-3 xl:block" />
                Clear
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap xl:gap-2">
              <button
                type="button"
                onClick={handleBulkFavoriteToggle}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Heart className="hidden h-3 w-3 xl:block" />
                {selectedClips.every(clip => clip.metadata?.favorite) ? 'Unfavorite' : 'Favorite'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkTagMode('add')
                  setShowTagModal(true)
                  setBulkTagValue('')
                }}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Tag className="hidden h-3 w-3 xl:block" />
                Add Tag
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkTagMode('remove')
                  setShowTagModal(true)
                  setBulkTagValue('')
                }}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Tag className="hidden h-3 w-3 xl:block" />
                Remove Tag
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkGameMode('add')
                  setShowGameModal(true)
                  setBulkGameValue('')
                  setGameSearchQuery('')
                }}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Gamepad2 className="hidden h-3 w-3 xl:block" />
                Add Game
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkGameMode('remove')
                  setShowGameModal(true)
                  setBulkGameValue('')
                  setGameSearchQuery('')
                }}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Gamepad2 className="hidden h-3 w-3 xl:block" />
                Remove Game
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowExportSizeDropdown(prev => !prev)}
                  disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                  className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
                >
                  Size:
                  <span className="text-text-primary">
                    {bulkTargetSizeMB === 'original' ? 'Original' : `${bulkTargetSizeMB}MB`}
                  </span>
                </button>
                {showExportSizeDropdown && (
                  <div className="absolute right-0 top-9 z-20 w-36 overflow-hidden rounded-lg border border-border bg-background-secondary shadow-lg">
                    {[
                      { label: 'Keep original', value: 'original' as const },
                      { label: 'Up to 10 MB', value: 10 },
                      { label: 'Up to 50 MB', value: 50 },
                      { label: 'Up to 100 MB', value: 100 },
                    ].map(option => (
                      <button
                        key={option.label}
                        type="button"
                        onClick={() => {
                          setBulkTargetSizeMB(option.value)
                          setShowExportSizeDropdown(false)
                        }}
                        className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-background-tertiary ${
                          bulkTargetSizeMB === option.value
                            ? 'text-accent-primary'
                            : 'text-text-secondary'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <label className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs text-text-muted">
                <span className="hidden xl:inline">Compression:</span>
                <select
                  aria-label="Compression"
                  value={bulkExportCodec}
                  onChange={event =>
                    setBulkExportCodec(event.target.value === 'av1' ? 'av1' : 'h264')
                  }
                  disabled={bulkTargetSizeMB === 'original' || isBulkExporting}
                  title="AV1 gives better quality per MB but takes longer on graphics cards without AV1 encoding"
                  className="bg-transparent text-text-primary outline-none disabled:opacity-50"
                >
                  <option value="h264">H.264</option>
                  <option value="av1">AV1</option>
                </select>
              </label>
              <button
                type="button"
                onClick={handleBulkExport}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-border bg-background-secondary px-2 py-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Download className="hidden h-3 w-3 xl:block" />
                Export
              </button>
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(true)}
                disabled={isBulkDeleting || isBulkTagApplying || isBulkExporting}
                className="flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1.5 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Trash2 className="hidden h-3 w-3 xl:block" />
                Delete
              </button>
            </div>
          </div>

          {isBulkExporting && (
            <div className="border-t border-border px-6 py-2">
              <div className="flex items-center justify-between text-xs text-text-muted">
                <span>
                  Exporting {bulkExportIndex}/{bulkExportTotal}
                  {bulkExportCurrent ? ` • ${bulkExportCurrent}` : ''}
                </span>
                <button
                  type="button"
                  onClick={handleCancelExport}
                  className="rounded-md border border-border bg-background-secondary px-2 py-1 text-xs text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                >
                  Stop
                </button>
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-background-tertiary">
                <div
                  className="h-full bg-accent-primary transition-all duration-300"
                  style={{ width: `${bulkExportProgress}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Outside the selection toolbar: finishing an export clears the selection */}
      {!isBulkExporting && bulkExportErrors.length > 0 && (
        <div className="flex shrink-0 items-center gap-3 border-b border-red-500/30 bg-red-500/10 px-6 py-2 text-xs text-red-400">
          <p className="min-w-0 flex-1 truncate" title={bulkExportErrors.join('\n')}>
            Export errors: {bulkExportErrors.slice(0, 2).join(', ')}
            {bulkExportErrors.length > 2 ? ` +${bulkExportErrors.length - 2} more` : ''}
          </p>
          <button
            type="button"
            onClick={() => setBulkExportErrors([])}
            aria-label="Dismiss export errors"
            title="Dismiss"
            className="rounded-md p-1 transition-colors hover:bg-red-500/20"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background-secondary/50 px-6">
        <button
          onClick={() => {
            setFilterBy('all')
            setShowFavoritesOnly(false)
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-all ${
            libraryState.filterBy === 'all' && !libraryState.showFavoritesOnly
              ? 'bg-accent-primary text-background-primary'
              : 'text-text-muted hover:bg-background-tertiary hover:text-text-primary'
          }`}
        >
          All
        </button>
        <button
          onClick={() => {
            setFilterBy('favorites')
            setShowFavoritesOnly(true)
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-all ${
            libraryState.filterBy === 'favorites' || libraryState.showFavoritesOnly
              ? 'bg-accent-primary text-background-primary'
              : 'text-text-muted hover:bg-background-tertiary hover:text-text-primary'
          }`}
        >
          Favorites
        </button>

        {/* Tag Filter Dropdown */}
        {allTags.length > 0 && (
          <>
            <div className="mx-2 h-6 w-px bg-border" />
            <div className="flex items-center">
              <div className="relative">
                <select
                  value={libraryState.selectedTag || ''}
                  onChange={e => {
                    const value = e.target.value
                    setSelectedTag(value || null)
                  }}
                  className={`cursor-pointer appearance-none rounded-md px-3 py-1.5 pr-8 text-sm font-medium transition-all ${
                    libraryState.selectedTag
                      ? 'bg-accent-primary text-background-primary'
                      : 'bg-background-secondary text-text-muted hover:bg-background-tertiary hover:text-text-primary'
                  }`}
                >
                  <option value="">All Tags</option>
                  {allTags.map(tag => (
                    <option key={tag} value={tag}>
                      {tag} ({tagCounts[tag]})
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className={`pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 ${
                    libraryState.selectedTag ? 'text-background-primary' : 'text-text-muted'
                  }`}
                />
              </div>
              {libraryState.selectedTag && (
                <button
                  onClick={() => setSelectedTag(null)}
                  className="ml-2 rounded-md p-1 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                  title="Clear tag filter"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </>
        )}

        {/* Game Filter Dropdown - Always visible */}
        <div className="mx-2 h-6 w-px bg-border" />
        <div className="flex items-center">
          {allGames.length > 0 ? (
            <>
              <div className="relative">
                <Gamepad2
                  className={`pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 ${
                    libraryState.selectedGame ? 'text-background-primary' : 'text-text-muted'
                  }`}
                />
                <select
                  value={libraryState.selectedGame || ''}
                  onChange={e => {
                    const value = e.target.value
                    setSelectedGame(value || null)
                  }}
                  className={`cursor-pointer appearance-none rounded-md py-1.5 pl-7 pr-8 text-sm font-medium transition-all ${
                    libraryState.selectedGame
                      ? 'bg-accent-primary text-background-primary'
                      : 'bg-background-secondary text-text-muted hover:bg-background-tertiary hover:text-text-primary'
                  }`}
                >
                  <option value="">All Games</option>
                  {allGames.map(game => (
                    <option key={game} value={game}>
                      {game} ({gameCounts[game]})
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className={`pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 ${
                    libraryState.selectedGame ? 'text-background-primary' : 'text-text-muted'
                  }`}
                />
              </div>
              {libraryState.selectedGame && (
                <button
                  type="button"
                  onClick={() => setSelectedGame(null)}
                  className="ml-2 rounded-md p-1 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                  title="Clear game filter"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs text-text-muted">No games tagged</span>
              <button
                type="button"
                onClick={() => {
                  if (clips.length > 0) {
                    setEditingGameClip(clips[0])
                  }
                }}
                disabled={clips.length === 0}
                className="flex items-center gap-1 rounded-md bg-background-secondary px-2 py-1 text-xs text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                title={
                  clips.length === 0 ? 'No clips available to tag' : 'Add game to the first clip'
                }
              >
                <Plus className="h-3 w-3" />
                Add Game
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Content */}
      {/* Its own opaque background lets Chromium scroll it without repainting every frame. */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto bg-background-primary p-6"
      >
        {loading && clips.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="flex flex-col items-center gap-4 text-text-muted">
              <Loader2 className="h-8 w-8 animate-spin" />
              <p>Loading clips...</p>
            </div>
          </div>
        ) : error ? (
          <EmptyState icon={AlertTriangle} title="Could not load your clips" tone="error">
            <p>{error}</p>
            <button type="button" onClick={loadClips} className="btn-primary mt-5 text-sm">
              Try again
            </button>
          </EmptyState>
        ) : clips.length === 0 ? (
          <EmptyState icon={Film} title="No clips yet">
            {saveHotkey ? (
              <p>
                Press{' '}
                <kbd className="mx-0.5 rounded border border-border bg-background-tertiary px-2 py-0.5 font-mono text-xs text-text-primary">
                  {saveHotkey}
                </kbd>{' '}
                while you play and your clip shows up here.
              </p>
            ) : (
              <p>Clips you save show up here.</p>
            )}
          </EmptyState>
        ) : filteredAndSortedClips.length === 0 ? (
          onlyFavoritesFilter ? (
            <EmptyState icon={Star} title="No favorites yet">
              <p>Open a clip and press the star to keep it here.</p>
            </EmptyState>
          ) : (
            <EmptyState icon={SearchX} title="No matching clips">
              <p>
                {libraryState.searchQuery
                  ? `Nothing matches “${libraryState.searchQuery}”${hasListFilter ? ' with these filters' : ''}.`
                  : 'No clip matches all of these filters.'}
              </p>
              <button type="button" onClick={clearFilters} className="btn-secondary mt-5 text-sm">
                {hasListFilter ? 'Clear filters' : 'Clear search'}
              </button>
            </EmptyState>
          )
        ) : (
          <>
            {/* Spacer for rows above visible range */}
            {topSpacerHeight > 0 && <div style={{ height: topSpacerHeight }} />}

            {/* Visible clips grid */}
            {visibleRows.map(({ rowIndex, clips: rowClips }) => (
              <div
                key={rowIndex}
                ref={getRowRefCallback(rowIndex)}
                style={{ paddingBottom: rowIndex < totalRows - 1 ? rowGap : 0 }}
              >
                <div
                  className={isGrid ? 'grid gap-4' : 'grid grid-cols-1'}
                  style={{
                    gridTemplateColumns: isGrid ? `repeat(${cols}, minmax(0, 1fr))` : undefined,
                  }}
                >
                  {rowClips.map((clip, index) => {
                    const clipIndex = rowIndex * cols + index
                    const pictures = thumbnails[clip.id] ?? {}
                    const picture = pictures[pictureCutMs(clip.metadata)]
                    return (
                      <ClipCard
                        key={clip.id}
                        clip={clip}
                        clipIndex={clipIndex}
                        viewMode={libraryState.viewMode}
                        formatFileSize={formatFileSize}
                        formatDate={formatDate}
                        // Until the picture of a new cut is ready, an older one does.
                        thumbnailUrl={picture ?? Object.values(pictures)[0]}
                        isThumbnailCurrent={Boolean(picture)}
                        metadata={metadata[clip.id]}
                        isSelected={selectedClipIds.has(clip.id)}
                        showSelection={selectionActive}
                        onGenerateThumbnail={generateThumbnail}
                        onFetchMetadata={fetchMetadata}
                        onCardClick={handleCardClick}
                        onToggleSelect={handleToggleSelect}
                        onEditGame={handleEditGame}
                        previewSrc={
                          isActive && hoverPreviewEnabled && hoverPreviewClipId === clip.id
                            ? clipVideoUrl(clip.path, clip.modifiedAt)
                            : undefined
                        }
                        isPreviewActive={
                          isActive && hoverPreviewEnabled && hoverPreviewClipId === clip.id
                        }
                        onPreviewStart={hoverPreviewEnabled ? requestHoverPreview : undefined}
                        onPreviewStop={hoverPreviewEnabled ? stopHoverPreview : undefined}
                      />
                    )
                  })}
                </div>
              </div>
            ))}

            {/* Spacer for rows below visible range */}
            {bottomSpacerHeight > 0 && <div style={{ height: bottomSpacerHeight }} />}
          </>
        )}
      </div>

      {/* Result of the last bulk action. The selection toolbar is already gone by then. */}
      <div
        role="status"
        className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-6"
      >
        {bulkActionMessage && (
          <div className="flex animate-slide-up items-center gap-2.5 rounded-lg border border-border bg-background-elevated px-4 py-3 text-sm font-medium text-text-primary shadow-lg shadow-black/50">
            {/fail|error/i.test(bulkActionMessage) ? (
              <AlertTriangle className="h-4 w-4 text-red-400" />
            ) : (
              <CheckCircle className="h-4 w-4 text-accent-primary" />
            )}
            {bulkActionMessage}
          </div>
        )}
      </div>

      {/* Bulk Delete Confirmation */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-96 rounded-xl border border-border bg-background-secondary p-6 shadow-2xl">
            <h3 className="mb-2 text-lg font-semibold text-text-primary">
              Delete {selectedCount} clip{selectedCount === 1 ? '' : 's'}?
            </h3>
            <p className="mb-4 text-sm text-text-muted">
              This will permanently delete the selected clips. This action cannot be undone.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="btn-secondary"
                disabled={isBulkDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleBulkDelete}
                disabled={isBulkDeleting}
                className="rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isBulkDeleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Tag Modal */}
      {showTagModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-96 rounded-xl border border-border bg-background-secondary p-6 shadow-2xl">
            <h3 className="mb-2 text-lg font-semibold text-text-primary">
              {bulkTagMode === 'add' ? 'Add Tag' : 'Remove Tag'}
            </h3>
            <p className="mb-4 text-sm text-text-muted">
              Apply to {selectedCount} clip{selectedCount === 1 ? '' : 's'}.
            </p>
            <input
              type="text"
              value={bulkTagValue}
              onChange={e => setBulkTagValue(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && applyBulkTags()}
              placeholder={bulkTagMode === 'add' ? 'e.g. clutch' : 'select a tag to remove'}
              className="input w-full"
            />
            <div className="mt-3 max-h-32 overflow-y-auto rounded-lg border border-border bg-background-primary/40 p-2">
              {(bulkTagMode === 'add' ? allTags : selectedTags).length === 0 ? (
                <p className="text-xs text-text-muted">
                  {bulkTagMode === 'add' ? 'No tags exist yet.' : 'No tags on selected clips.'}
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {(bulkTagMode === 'add' ? allTags : selectedTags).map(tag => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setBulkTagValue(tag)}
                      className={`rounded-full px-2 py-1 text-xs transition-colors ${
                        bulkTagValue === tag
                          ? 'bg-accent-primary text-background-primary'
                          : 'bg-background-tertiary text-text-muted hover:text-text-primary'
                      }`}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowTagModal(false)
                  setBulkTagValue('')
                }}
                className="btn-secondary"
                disabled={isBulkTagApplying}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyBulkTags}
                disabled={isBulkTagApplying || bulkTagValue.trim().length === 0}
                className="btn-primary"
              >
                {isBulkTagApplying ? 'Applying...' : bulkTagMode === 'add' ? 'Add' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Game Modal */}
      {showGameModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-[420px] rounded-xl border border-border bg-background-secondary p-6 shadow-2xl">
            <h3 className="mb-2 text-lg font-semibold text-text-primary">
              {bulkGameMode === 'add' ? 'Add Game Tag' : 'Remove Game Tag'}
            </h3>
            <p className="mb-4 text-sm text-text-muted">
              Apply to {selectedCount} clip{selectedCount === 1 ? '' : 's'}.
            </p>

            {bulkGameMode === 'add' ? (
              <>
                <input
                  type="text"
                  value={gameSearchQuery}
                  onChange={e => setGameSearchQuery(e.target.value)}
                  placeholder="Search games..."
                  className="input w-full"
                />
                <div className="mt-3 max-h-48 overflow-y-auto rounded-lg border border-border bg-background-primary/40 p-2">
                  {gamesLoading ? (
                    <p className="text-xs text-text-muted">Loading games...</p>
                  ) : filteredGamesList.length === 0 ? (
                    <p className="text-xs text-text-muted">No games found.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {filteredGamesList.map(game => (
                        <button
                          key={game}
                          type="button"
                          onClick={() => setBulkGameValue(game)}
                          className={`rounded-full px-2 py-1 text-xs transition-colors ${
                            bulkGameValue === game
                              ? 'bg-accent-primary text-background-primary'
                              : 'bg-background-tertiary text-text-muted hover:text-text-primary'
                          }`}
                        >
                          {game}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-background-primary/40 p-2">
                {selectedGames.length === 0 ? (
                  <p className="text-xs text-text-muted">No game tags on selected clips.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {selectedGames.map(game => (
                      <button
                        key={game}
                        type="button"
                        onClick={() => setBulkGameValue(game)}
                        className={`rounded-full px-2 py-1 text-xs transition-colors ${
                          bulkGameValue === game
                            ? 'bg-red-500 text-white'
                            : 'bg-background-tertiary text-text-muted hover:text-text-primary'
                        }`}
                      >
                        {game}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowGameModal(false)
                  setBulkGameValue('')
                  setGameSearchQuery('')
                }}
                className="btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyBulkGame}
                disabled={bulkGameValue.trim().length === 0}
                className="btn-primary"
              >
                {bulkGameMode === 'add' ? 'Add' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Game Tag Editor Modal */}
      <GameTagEditor
        isOpen={!!editingGameClip}
        onClose={() => setEditingGameClip(null)}
        clip={editingGameClip}
        currentGame={editingGameClip?.metadata?.game || null}
        onSave={handleSaveGame}
      />
    </div>
  )
}
