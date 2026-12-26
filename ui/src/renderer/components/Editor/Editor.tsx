import { useRef, useState, useEffect, useCallback, useMemo } from 'react'
import type { FC } from 'react'
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Scissors,
  X,
  Download,
  Maximize,
  Settings2,
  Layers,
  Loader2,
  Check,
  CheckCircle,
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Star,
  Trash2,
  Gamepad2,
  Mic,
  Headphones,
  Music,
  Globe,
  ShieldCheck,
} from 'lucide-react'
import { GameTagEditor } from '../GameTagEditor'
import { formatTime, PlaybackClock, Playhead, usePlaybackPosition } from './PlaybackPosition'
import { clipVideoUrl, followVideoFrames, releaseVideo, silenceVideo } from '../../utils/media'
import { formatGainPercent, gainToSlider, sliderToGain } from '../../utils/volumeScale'
import type { VideoMetadata } from '../../hooks/useVideoMetadata'
import { useStreamingAudio } from '../../hooks/useStreamingAudio'
import type { StreamingAudioTrack } from '../../hooks/useStreamingAudio'
import type {
  ClipInfo,
  ClipMetadata,
  ClipAudioTrackMetadata,
  AudioTrackUrls,
  AudioTrackSetting,
  ExportDefaults,
} from '../../types/electron'

interface EditorProps {
  clip: ClipInfo
  metadata: VideoMetadata
  onClose: () => void
  onSave?: (clipId: string, metadata: ClipMetadata) => void
  onOpenClip?: (clip: ClipInfo, metadata: VideoMetadata) => void
  getAdjacentClip?: (
    clipId: string,
    direction: 'previous' | 'next'
  ) => { clip: ClipInfo; metadata: VideoMetadata } | null
  skipSeconds?: number
  exportDefaults?: ExportDefaults
}

const MIN_TRIM_LENGTH = 1
// This close to the end marker, check on every monitor refresh so the loop stays exact.
const LOOP_PRECISION_SECONDS = 0.25

const toFiniteNumber = (value: number | undefined | null): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0
  }

  return value
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max)

const sanitizeDuration = (value: number | undefined | null): number =>
  Math.max(0, toFiniteNumber(value))

const getSafeTimelineDuration = (value: number): number => {
  const duration = sanitizeDuration(value)
  return duration > 0 ? duration : 1
}

const resolveAudioEnabled = (track?: AudioTrackSetting): boolean => {
  if (typeof track === 'boolean') return track
  return track?.enabled ?? true
}

const resolveAudioMuted = (track?: AudioTrackSetting): boolean => {
  if (typeof track === 'boolean') return false
  return track?.muted ?? false
}

const resolveAudioVolume = (track?: AudioTrackSetting): number => {
  if (typeof track === 'boolean') return 0.7
  return track?.volume ?? 0.7
}

const formatAppSubtitle = (apps?: string[]): string => {
  if (!apps || apps.length === 0) return ''
  return apps
    .map(app => app.replace(/\.exe$/i, ''))
    .slice(0, 3)
    .join(', ')
}

const buildInitialTracks = (
  clipMetadata: ClipMetadata | null | undefined,
  streamCount: number
): { tracks: ClipAudioTrackMetadata[]; mode: 'classic' | 'per-app' | 'system-backup' } => {
  const savedTracks = clipMetadata?.audio?.tracks
  if (Array.isArray(savedTracks) && savedTracks.length > 2) {
    const normalized: ClipAudioTrackMetadata[] = savedTracks.map(t => ({
      index: t.index,
      id: t.id,
      label: t.label,
      role: t.role,
      apps: t.apps,
      hasAudio: t.hasAudio ?? true,
      enabled: t.enabled ?? true,
      muted: t.muted ?? false,
      volume: typeof t.volume === 'number' && Number.isFinite(t.volume) ? t.volume : 1,
    }))
    const hasPerAppAudio = normalized.some(
      t => (t.role === 'game' || t.role === 'custom') && t.hasAudio !== false
    )
    const mode: 'per-app' | 'system-backup' =
      clipMetadata?.audio?.mode === 'system-backup' || !hasPerAppAudio ? 'system-backup' : 'per-app'
    return { tracks: normalized, mode }
  }

  if (streamCount > 2) {
    const fallbackTracks: ClipAudioTrackMetadata[] = [
      {
        index: 1,
        id: 'system',
        label: 'System Audio',
        role: 'system-backup',
        hasAudio: true,
        enabled: false,
        muted: true,
        volume: 1,
      },
      {
        index: 2,
        id: 'microphone',
        label: 'Microphone',
        role: 'microphone',
        hasAudio: true,
        enabled: true,
        muted: false,
        volume: 1,
      },
    ]
    for (let i = 3; i <= Math.min(streamCount, 6); i += 1) {
      fallbackTracks.push({
        index: i,
        id: i === 3 ? 'game' : `track_${i}`,
        label: i === 3 ? clipMetadata?.game || 'Game' : `Track ${i}`,
        role: i === 3 ? 'game' : 'custom',
        hasAudio: true,
        enabled: true,
        muted: false,
        volume: 1,
      })
    }
    return { tracks: fallbackTracks, mode: 'per-app' }
  }

  const t1 = clipMetadata?.audio?.track1
  const t2 = clipMetadata?.audio?.track2
  return {
    mode: 'classic',
    tracks: [
      {
        index: 1,
        id: 'system',
        label: 'Desktop Audio',
        role: 'system',
        hasAudio: true,
        enabled: resolveAudioEnabled(t1),
        muted: resolveAudioMuted(t1),
        volume: resolveAudioVolume(t1),
      },
      {
        index: 2,
        id: 'microphone',
        label: 'Microphone',
        role: 'microphone',
        hasAudio: true,
        enabled: resolveAudioEnabled(t2),
        muted: resolveAudioMuted(t2),
        volume: resolveAudioVolume(t2),
      },
    ],
  }
}

export const Editor: FC<EditorProps> = ({
  clip,
  metadata,
  onClose,
  onSave,
  onOpenClip,
  getAdjacentClip,
  skipSeconds = 5,
  exportDefaults,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const [resolvedMetadata, setResolvedMetadata] = useState(metadata)
  const [isPlaying, setIsPlaying] = useState(false)
  // Moves on every frame during playback, without rendering the editor.
  const position = usePlaybackPosition()
  // Where the playhead last came to rest: after a seek, a pause or a loop.
  const [settledTime, setSettledTime] = useState(0)
  const setCurrentTime = useCallback(
    (next: number | ((previous: number) => number)) => {
      const time = typeof next === 'function' ? next(position.get()) : next
      position.set(time)
      setSettledTime(time)
    },
    [position]
  )
  const [duration, setDuration] = useState(metadata.duration || 0)

  const startAudioPlaybackRef = useRef<((fromTime: number) => void) | null>(null)

  // Audio track sources and multi-track state (supports 2-track classic and 3..6-track per-app clips)
  const initialAudio = useMemo(
    () => buildInitialTracks(clip.metadata, metadata.audioTracks),
    [clip.id]
  )
  const [audioTrackUrls, setAudioTrackUrls] = useState<Record<number, string>>({})
  const [editorTracks, setEditorTracks] = useState<ClipAudioTrackMetadata[]>(initialAudio.tracks)
  const [audioMode, setAudioMode] = useState<'classic' | 'per-app' | 'system-backup'>(
    initialAudio.mode
  )
  const [isLoadingAudio, setIsLoadingAudio] = useState(false)
  const [isLoadingBackupTrack, setIsLoadingBackupTrack] = useState(false)

  // Trim markers (in seconds)
  const [trimStart, setTrimStart] = useState(clip.metadata?.trim?.start ?? 0)
  const [trimEnd, setTrimEnd] = useState(clip.metadata?.trim?.end ?? resolvedMetadata.duration ?? 0)
  const [isDragging, setIsDragging] = useState<'start' | 'end' | 'playhead' | null>(null)

  const [isFavorite, setIsFavorite] = useState(clip.metadata?.favorite || false)
  const [tags, setTags] = useState<string[]>(clip.metadata?.tags || [])
  const [newTag, setNewTag] = useState('')
  const [game, setGame] = useState(clip.metadata?.game || '')
  const [isEditingGame, setIsEditingGame] = useState(false)

  // Track if we've already set trim end from video (to avoid re-setting on re-renders)
  const isVideoDurationSetRef = useRef(false)
  // Track if trimEnd was explicitly set from metadata
  const isTrimEndFromMetadataRef = useRef(clip.metadata?.trim?.end !== undefined)

  // Delete state
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const deletingRef = useRef(false)

  // Trim in place state
  const [isTrimming, setIsTrimming] = useState(false)
  const [trimProgress, setTrimProgress] = useState(0)
  const [showTrimConfirm, setShowTrimConfirm] = useState(false)
  const [trimError, setTrimError] = useState<string | null>(null)
  const [audioError, setAudioError] = useState<string | null>(null)
  const trimmingRef = useRef(false)
  const [audioExtractionKey, setAudioExtractionKey] = useState(0)
  const hasRetriedAudioDecodeRef = useRef(false)
  const forceAudioReextractRef = useRef(false)

  // Export state
  const [isExporting, setIsExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState(0)
  const [exportStatus, setExportStatus] = useState<'idle' | 'success' | 'error'>('idle')
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const [targetSizeMB, setTargetSizeMB] = useState<number | 'original'>(
    exportDefaults?.targetSizeMB ?? 10
  )
  const [exportCodec, setExportCodec] = useState<'h264' | 'av1'>(exportDefaults?.codec ?? 'av1')
  const [showSizeDropdown, setShowSizeDropdown] = useState(false)
  const [exportFps, setExportFps] = useState<number | 'original'>(exportDefaults?.fps ?? 'original')
  const [exportResolution, setExportResolution] = useState<string>(
    exportDefaults?.resolution ?? 'original'
  )
  const [videoSrc, setVideoSrc] = useState(clipVideoUrl(clip.path, clip.modifiedAt))
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flushPendingEditorStateRef = useRef<(() => Promise<boolean>) | null>(null)
  const [isEditorHydrated, setIsEditorHydrated] = useState(false)
  const safeDuration = getSafeTimelineDuration(duration)
  const minTrimLength = Math.min(MIN_TRIM_LENGTH, safeDuration)
  const clampedTrimStart = clamp(toFiniteNumber(trimStart), 0, safeDuration)
  const clampedTrimEnd = clamp(toFiniteNumber(trimEnd), clampedTrimStart, safeDuration)
  const clampedCurrentTime = clamp(toFiniteNumber(settledTime), 0, safeDuration)
  const hasResolvedDimensions = resolvedMetadata.width > 0 && resolvedMetadata.height > 0
  const hasResolvedFps = resolvedMetadata.fps > 0
  const hasResolvedBitrate = resolvedMetadata.bitrate > 0

  useEffect(() => {
    setResolvedMetadata(metadata)
  }, [metadata, clip.id])

  useEffect(() => {
    if (metadata.duration > 0 && metadata.width > 0 && metadata.height > 0 && metadata.fps > 0) {
      return
    }

    let cancelled = false

    const loadResolvedMetadata = async () => {
      try {
        const nextMetadata = await window.electronAPI.getVideoMetadata(clip.path)
        if (!cancelled) {
          setResolvedMetadata(nextMetadata)
        }
      } catch (error) {
        console.error('[Editor] Failed to load video metadata:', error)
      }
    }

    void loadResolvedMetadata()

    return () => {
      cancelled = true
    }
  }, [clip.path, clip.id, metadata])

  const syncTimelineBounds = useCallback(
    (nextDuration: number, options?: { forceTrimEnd?: boolean }) => {
      const sanitizedDuration = sanitizeDuration(nextDuration)
      setDuration(sanitizedDuration)

      if (sanitizedDuration <= 0) {
        setTrimStart(0)
        setTrimEnd(0)
        setCurrentTime(0)
        return
      }

      setTrimStart(prevTrimStart => {
        const newTrimStart = clamp(toFiniteNumber(prevTrimStart), 0, sanitizedDuration)

        setTrimEnd(prevTrimEnd => {
          const newTrimEnd = options?.forceTrimEnd
            ? sanitizedDuration
            : clamp(
                toFiniteNumber(prevTrimEnd),
                Math.min(newTrimStart + MIN_TRIM_LENGTH, sanitizedDuration),
                sanitizedDuration
              )

          setCurrentTime(prevCurrentTime =>
            clamp(toFiniteNumber(prevCurrentTime), newTrimStart, newTrimEnd)
          )

          return newTrimEnd
        })

        return newTrimStart
      })
    },
    [setCurrentTime]
  )

  // Load editor state from disk
  useEffect(() => {
    let cancelled = false
    setIsEditorHydrated(false)

    const loadEditorState = async () => {
      try {
        // Load from clips-metadata folder (single source of truth)
        const clipMetadata = await window.electronAPI.editor.loadState(clip.id)
        if (cancelled) {
          return
        }

        const fallbackTrimStart = clip.metadata?.trim?.start ?? 0
        const fallbackTrimEnd = clip.metadata?.trim?.end ?? resolvedMetadata.duration ?? 0
        const fallbackPlayhead = clip.metadata?.playheadPosition ?? 0
        const hydratedAudio = buildInitialTracks(
          clipMetadata ?? clip.metadata,
          resolvedMetadata.audioTracks
        )

        isVideoDurationSetRef.current = false
        isTrimEndFromMetadataRef.current = clip.metadata?.trim?.end !== undefined

        // Reset all editor state to clip-specific defaults before applying persisted metadata.
        setDuration(resolvedMetadata.duration || 0)
        setTrimStart(fallbackTrimStart)
        setTrimEnd(fallbackTrimEnd)
        setEditorTracks(hydratedAudio.tracks)
        setAudioMode(hydratedAudio.mode)
        setIsFavorite(Boolean(clip.metadata?.favorite))
        setTags(Array.isArray(clip.metadata?.tags) ? clip.metadata.tags : [])
        setGame(typeof clip.metadata?.game === 'string' ? clip.metadata.game : '')
        setCurrentTime(fallbackPlayhead)
        if (videoRef.current) {
          videoRef.current.currentTime = fallbackPlayhead
        }

        if (clipMetadata) {
          console.log('[Editor] Loading metadata for clip:', clip.id)

          // Apply trim markers from persisted state when available.
          if (clipMetadata.trim) {
            setTrimStart(Math.max(0, toFiniteNumber(clipMetadata.trim.start)))
            setTrimEnd(Math.max(0, toFiniteNumber(clipMetadata.trim.end)))
            isTrimEndFromMetadataRef.current = true
          }

          // Apply favorite and tags
          if (clipMetadata.favorite !== undefined) {
            setIsFavorite(clipMetadata.favorite)
          }
          if (clipMetadata.tags) {
            setTags(clipMetadata.tags)
          }
          if (clipMetadata.game !== undefined) {
            setGame(clipMetadata.game)
          }

          // Apply playhead position
          if (clipMetadata.playheadPosition !== undefined) {
            setCurrentTime(Math.max(0, toFiniteNumber(clipMetadata.playheadPosition)))
            if (videoRef.current) {
              videoRef.current.currentTime = Math.max(
                0,
                toFiniteNumber(clipMetadata.playheadPosition)
              )
            }
          }
        }
      } catch (error) {
        console.error('[Editor] Failed to load editor state:', error)
      } finally {
        if (!cancelled) {
          setIsEditorHydrated(true)
        }
      }
    }

    void loadEditorState()

    return () => {
      cancelled = true
    }
  }, [clip.id])

  // Update duration when metadata changes
  useEffect(() => {
    const nextDuration = sanitizeDuration(resolvedMetadata.duration)
    if (nextDuration > 0) {
      syncTimelineBounds(nextDuration, { forceTrimEnd: trimEnd === 0 })
    }
  }, [resolvedMetadata, syncTimelineBounds, trimEnd])

  // Reset one-shot audio recovery state when switching clips.
  useEffect(() => {
    hasRetriedAudioDecodeRef.current = false
    forceAudioReextractRef.current = false
    setAudioTrackUrls({})
    setAudioError(null)
    setTrimError(null)
    setIsLoadingAudio(false)
    setIsLoadingBackupTrack(false)
  }, [clip.id])

  const isPerAppClip = useMemo(
    () => editorTracks.some(t => t.role === 'game' || t.role === 'custom'),
    [editorTracks]
  )
  const activePerAppTracks = useMemo(
    () =>
      editorTracks.filter(t => (t.role === 'game' || t.role === 'custom') && t.hasAudio !== false),
    [editorTracks]
  )
  const hasAnyPerAppAudio = activePerAppTracks.length > 0
  const systemBackupTrack = useMemo(
    () => editorTracks.find(t => t.role === 'system-backup'),
    [editorTracks]
  )
  const micTrack = useMemo(() => editorTracks.find(t => t.role === 'microphone'), [editorTracks])
  const isTrackEffectivelyEnabled = useCallback(
    (track: ClipAudioTrackMetadata): boolean => {
      if (!track.enabled) return false
      if (!isPerAppClip) return true
      if (track.role === 'microphone') return true
      if (track.role === 'system-backup') return audioMode === 'system-backup'
      if (track.role === 'game' || track.role === 'custom') {
        return audioMode === 'per-app' && track.hasAudio !== false
      }
      return true
    },
    [isPerAppClip, audioMode]
  )

  const buildEditorMetadata = useCallback((): ClipMetadata => {
    const t1 = editorTracks.find(t => t.index === 1)
    const t2 = editorTracks.find(t => t.index === 2)
    return {
      favorite: isFavorite,
      tags,
      game,
      trim: {
        start: clampedTrimStart,
        end: clampedTrimEnd,
      },
      audio: {
        ...(isPerAppClip
          ? { mode: audioMode === 'system-backup' ? 'system-backup' : 'per-app' }
          : {}),
        track1: {
          enabled: t1 ? isTrackEffectivelyEnabled(t1) : true,
          muted: t1 ? t1.muted : false,
          volume: t1 ? t1.volume : 0.7,
        },
        track2: {
          enabled: t2 ? isTrackEffectivelyEnabled(t2) : true,
          muted: t2 ? t2.muted : false,
          volume: t2 ? t2.volume : 0.7,
        },
        ...(isPerAppClip ? { tracks: editorTracks } : {}),
      },
      playheadPosition: clamp(
        toFiniteNumber(videoRef.current?.currentTime ?? clampedCurrentTime),
        0,
        safeDuration
      ),
      lastModified: new Date().toISOString(),
    }
  }, [
    isFavorite,
    tags,
    game,
    clampedTrimStart,
    clampedTrimEnd,
    isPerAppClip,
    audioMode,
    editorTracks,
    isTrackEffectivelyEnabled,
    clampedCurrentTime,
    safeDuration,
  ])

  const persistEditorState = useCallback(async () => {
    if (!clip.id || deletingRef.current) {
      return
    }

    try {
      const newMetadata = buildEditorMetadata()

      // Save everything to clips-metadata folder (single file)
      const saveSucceeded = await window.electronAPI.saveClipMetadata(clip.id, newMetadata)
      if (!saveSucceeded) {
        throw new Error('Failed to save clip metadata.')
      }

      // Trigger Library update (for real-time UI reflection)
      onSave?.(clip.id, newMetadata)
    } catch (error) {
      console.error('[Editor] Failed to save editor state:', error)
      throw error
    }
  }, [clip.id, buildEditorMetadata, onSave])

  const flushPendingEditorState = useCallback(async (): Promise<boolean> => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = null
    }

    if (!isEditorHydrated) {
      return true
    }

    try {
      await persistEditorState()
      return true
    } catch (error) {
      console.error('[Editor] Failed to flush pending editor state:', error)
      return false
    }
  }, [isEditorHydrated, persistEditorState])

  useEffect(() => {
    flushPendingEditorStateRef.current = flushPendingEditorState
  }, [flushPendingEditorState])

  // Save editor state when trim, playhead, or audio settings change
  useEffect(() => {
    if (!isEditorHydrated || isTrimming) {
      return
    }

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }

    saveTimeoutRef.current = setTimeout(() => {
      void persistEditorState().catch(error => {
        console.error('[Editor] Autosave failed:', error)
      })
    }, 500)

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = null
      }
    }
  }, [isEditorHydrated, persistEditorState, isPlaying, isTrimming])

  useEffect(() => {
    return () => {
      void flushPendingEditorStateRef.current?.()
    }
  }, [clip.id])

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = () => {
      if (showSizeDropdown) {
        setShowSizeDropdown(false)
      }
    }
    document.addEventListener('click', handleClickOutside)
    return () => document.removeEventListener('click', handleClickOutside)
  }, [showSizeDropdown])

  const activeExport = useRef<string | null>(null)
  useEffect(
    () =>
      window.electronAPI.on('export:progress', data => {
        const progress = data as { percent?: number; exportFilename?: string } | null
        if (!activeExport.current || progress?.exportFilename !== activeExport.current) return
        if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
          setExportProgress(Math.max(0, Math.min(100, progress.percent)))
        }
      }),
    []
  )

  // Listen for trim progress events
  useEffect(() => {
    const unsubscribe = window.electronAPI.on('trim:progress', (data: unknown) => {
      const payload = data as { percent?: number }
      if (typeof payload.percent === 'number') {
        setTrimProgress(payload.percent)
      }
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [])

  const handleAudioError = useCallback(() => {
    if (hasRetriedAudioDecodeRef.current) {
      setAudioError('Could not load clip audio. Close and reopen this clip to retry.')
      return
    }
    hasRetriedAudioDecodeRef.current = true
    forceAudioReextractRef.current = true
    setAudioTrackUrls({})
    setAudioExtractionKey(key => key + 1)
  }, [])

  const streamingTracks = useMemo<StreamingAudioTrack[]>(
    () =>
      editorTracks.map(track => {
        const active = isTrackEffectivelyEnabled(track) && !track.muted
        return {
          id: track.index,
          url: audioTrackUrls[track.index] ?? null,
          gain: active ? track.volume : 0,
        }
      }),
    [editorTracks, audioTrackUrls, isTrackEffectivelyEnabled]
  )

  const { startAudioPlayback, stopAudioPlayback, syncAudioPlayback, releaseAudioPlayback } =
    useStreamingAudio(videoRef, streamingTracks, handleAudioError)
  startAudioPlaybackRef.current = startAudioPlayback

  // Extract active audio tracks on mount / clip change.
  // For per-app clips in per-app mode, Track 1 (System Audio Backup) is extracted lazily only if toggled ON.
  useEffect(() => {
    if (!isEditorHydrated) return
    let cancelled = false

    void (async () => {
      setAudioTrackUrls({})
      setAudioError(null)

      if (!window.electronAPI?.extractAudioTracks || resolvedMetadata.audioTracks < 1) {
        if (!cancelled) {
          setAudioTrackUrls({})
        }
        forceAudioReextractRef.current = false
        return
      }

      // Decide initial track indices to extract
      let trackIndices: number[] | undefined
      if (isPerAppClip) {
        if (audioMode === 'per-app') {
          const wanted = new Set<number>()
          if (micTrack && micTrack.hasAudio !== false) wanted.add(micTrack.index)
          for (const t of activePerAppTracks) wanted.add(t.index)
          trackIndices = Array.from(wanted).sort((a, b) => a - b)
        } else {
          const wanted = new Set<number>([1])
          if (micTrack && micTrack.hasAudio !== false) wanted.add(micTrack.index)
          trackIndices = Array.from(wanted).sort((a, b) => a - b)
        }
      }

      setIsLoadingAudio(true)
      try {
        const forceReextract = forceAudioReextractRef.current
        const result: AudioTrackUrls = await window.electronAPI.extractAudioTracks(
          clip.id,
          clip.path,
          {
            ...(forceReextract ? { forceReextract: true } : {}),
            ...(trackIndices && trackIndices.length > 0 ? { trackIndices } : {}),
          }
        )

        if (forceReextract) {
          forceAudioReextractRef.current = false
        }

        if (!cancelled) {
          if (result.error) throw new Error(result.error)
          const urls: Record<number, string> = {}
          if (result.tracks) {
            for (const [k, v] of Object.entries(result.tracks)) {
              const num = Number(k)
              if (Number.isInteger(num) && typeof v === 'string' && v.trim().length > 0) {
                urls[num] = v
              }
            }
          }
          if (!urls[1] && typeof result.track1 === 'string' && result.track1.trim().length > 0) {
            urls[1] = result.track1
          }
          if (!urls[2] && typeof result.track2 === 'string' && result.track2.trim().length > 0) {
            urls[2] = result.track2
          }
          setAudioTrackUrls(urls)
        }
      } catch (error) {
        if (!cancelled)
          setAudioError('Could not prepare clip audio. Close and reopen this clip to retry.')
        console.error('Failed to extract audio tracks:', error)
      } finally {
        forceAudioReextractRef.current = false
        if (!cancelled) {
          setIsLoadingAudio(false)
        }
      }
    })()

    return () => {
      cancelled = true
      void window.electronAPI.cancelAudioExtraction(clip.id)
    }
  }, [clip.id, clip.path, resolvedMetadata.audioTracks, audioExtractionKey, isEditorHydrated])

  const { previousClip, nextClip } = useMemo(() => {
    if (!getAdjacentClip) {
      return {
        previousClip: null,
        nextClip: null,
      }
    }

    return {
      previousClip: getAdjacentClip(clip.id, 'previous'),
      nextClip: getAdjacentClip(clip.id, 'next'),
    }
  }, [clip.id, getAdjacentClip])

  const handleNavigateClip = useCallback(
    async (direction: 'previous' | 'next') => {
      if (!getAdjacentClip || !onOpenClip) {
        return
      }

      const adjacentClip = getAdjacentClip(clip.id, direction)
      if (!adjacentClip) {
        return
      }

      const saved = await flushPendingEditorState()
      if (!saved) {
        window.alert(
          'Could not save current clip edits. Please resolve the save error and try again.'
        )
        return
      }

      stopAudioPlayback()
      if (videoRef.current) {
        videoRef.current.pause()
      }

      onOpenClip(adjacentClip.clip, adjacentClip.metadata)
    },
    [clip.id, flushPendingEditorState, getAdjacentClip, onOpenClip, stopAudioPlayback]
  )

  // Track whether playhead is inside trim region (edge detection)
  const insideTrimRef = useRef(false)
  // Whether playback should loop within trim region (set on play/seek/skip from inside trim)
  const loopWithinTrimRef = useRef(false)
  // Where a dragged playhead went while the video was still seeking
  const queuedSeekRef = useRef<number | null>(null)
  // While the playhead is dragged, only the playhead and the clock follow the mouse. Rendering
  // the whole editor for every step of the drag takes the time the video needs to show pictures.
  const isScrubbingRef = useRef(false)
  // Stops the per-frame loop; stored in ref so play/pause handlers can start/stop it
  const stopFramesRef = useRef<(() => void) | null>(null)

  const updateLoopIntent = useCallback(
    (time: number) => {
      loopWithinTrimRef.current = time >= trimStart && time < trimEnd
    },
    [trimStart, trimEnd]
  )

  const stopFrameLoop = useCallback(() => {
    stopFramesRef.current?.()
    stopFramesRef.current = null
  }, [])

  const startFrameLoop = useCallback(() => {
    stopFrameLoop()
    const video = videoRef.current
    if (!video) return

    const tick = () => {
      syncAudioPlayback()
      const t = video.currentTime
      insideTrimRef.current = t >= trimStart && t < trimEnd

      if (loopWithinTrimRef.current && t >= trimEnd) {
        // Reached trim end while loop intent is active — loop to trim start
        video.currentTime = trimStart
        insideTrimRef.current = true
        setCurrentTime(trimStart)
        startAudioPlaybackRef.current?.(trimStart)
      } else {
        position.advance(t)
      }
    }

    stopFramesRef.current = followVideoFrames(
      video,
      tick,
      () => loopWithinTrimRef.current && video.currentTime >= trimEnd - LOOP_PRECISION_SECONDS
    )
  }, [trimStart, trimEnd, stopFrameLoop, syncAudioPlayback, position, setCurrentTime])

  // Video event handlers
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const handleLoadedMetadata = () => {
      queuedSeekRef.current = null
      setResolvedMetadata(previous => ({ ...previous, duration: video.duration }))
      syncTimelineBounds(video.duration, {
        forceTrimEnd: !isTrimEndFromMetadataRef.current,
      })
      isVideoDurationSetRef.current = true
    }

    const enforceMutedVideo = () => silenceVideo(video)
    enforceMutedVideo()

    const handlePlay = () => {
      enforceMutedVideo()
      if (video.paused || video.seeking || deletingRef.current || trimmingRef.current) return
      setIsPlaying(true)
      startAudioPlaybackRef.current?.(video.currentTime)
      const t = video.currentTime
      insideTrimRef.current = t >= trimStart && t < trimEnd
      loopWithinTrimRef.current = t >= trimStart && t < trimEnd
      startFrameLoop()
    }

    const handlePause = () => {
      setIsPlaying(false)
      stopAudioPlayback()
      stopFrameLoop()
      // Sync final position
      setCurrentTime(video.currentTime)
    }

    const handleWaiting = () => {
      stopAudioPlayback()
      stopFrameLoop()
    }

    const handleSeeked = () => {
      if (queuedSeekRef.current !== null) {
        video.currentTime = queuedSeekRef.current
        queuedSeekRef.current = null
        return
      }
      if (isScrubbingRef.current) position.set(video.currentTime)
      else setCurrentTime(video.currentTime)
      if (!video.paused && !video.ended) handlePlay()
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        video.pause()
        handlePause()
      }
    }

    const handleEnded = () => {
      // Native EOF can fire before the animation-frame trim check. Honor the
      // same loop intent when the end handle is still at the source duration.
      const restartTime = loopWithinTrimRef.current ? trimStart : 0
      video.currentTime = restartTime
      insideTrimRef.current = restartTime >= trimStart && restartTime < trimEnd
      loopWithinTrimRef.current = insideTrimRef.current
      setCurrentTime(restartTime)
      video.play().catch(() => {})
    }

    video.addEventListener('loadedmetadata', handleLoadedMetadata)
    video.addEventListener('playing', handlePlay)
    video.addEventListener('pause', handlePause)
    video.addEventListener('waiting', handleWaiting)
    video.addEventListener('seeking', handleWaiting)
    video.addEventListener('seeked', handleSeeked)
    video.addEventListener('volumechange', enforceMutedVideo)
    video.addEventListener('ended', handleEnded)
    document.addEventListener('fullscreenchange', enforceMutedVideo)
    document.addEventListener('visibilitychange', handleVisibility)

    // Restart the frame loop if video is currently playing (e.g. trim markers changed mid-playback)
    if (!video.paused && !video.ended) {
      const t = video.currentTime
      insideTrimRef.current = t >= trimStart && t < trimEnd
      loopWithinTrimRef.current = t >= trimStart && t < trimEnd
      startFrameLoop()
    }

    return () => {
      video.removeEventListener('loadedmetadata', handleLoadedMetadata)
      video.removeEventListener('playing', handlePlay)
      video.removeEventListener('pause', handlePause)
      video.removeEventListener('waiting', handleWaiting)
      video.removeEventListener('seeking', handleWaiting)
      video.removeEventListener('seeked', handleSeeked)
      video.removeEventListener('volumechange', enforceMutedVideo)
      video.removeEventListener('ended', handleEnded)
      document.removeEventListener('fullscreenchange', enforceMutedVideo)
      document.removeEventListener('visibilitychange', handleVisibility)
      stopFrameLoop()
    }
  }, [
    trimStart,
    trimEnd,
    startFrameLoop,
    stopFrameLoop,
    stopAudioPlayback,
    syncTimelineBounds,
    setCurrentTime,
    position,
  ])

  useEffect(() => {
    const video = videoRef.current
    // Restore the source when React repeats setup/cleanup during development.
    if (video && !video.hasAttribute('src')) video.src = videoSrc
    return () => {
      stopAudioPlayback()
      if (video) releaseVideo(video)
    }
  }, [stopAudioPlayback, videoSrc])

  // Handle video load errors - fallback to IPC file url
  const handleVideoError = useCallback(async () => {
    const video = videoRef.current
    if (!video || deletingRef.current || trimmingRef.current) return

    console.error('Video failed to load with protocol, trying IPC fallback...')

    try {
      if (window.electronAPI?.getVideoFileUrl) {
        const result = await window.electronAPI.getVideoFileUrl(clip.filename)
        if (result.success && result.url && !deletingRef.current && !trimmingRef.current) {
          console.log('Loading video via IPC file URL:', result.url)
          setVideoSrc(result.url)
        } else {
          console.error('Failed to get video file URL:', result.error)
        }
      }
    } catch (error) {
      console.error('Error in video fallback:', error)
    }
  }, [clip.filename])

  // Playback controls
  const togglePlay = useCallback(() => {
    const video = videoRef.current
    if (!video) return

    if (!video.paused) {
      video.pause()
    } else {
      void video.play()
    }
  }, [])

  const handleVideoClick = useCallback(
    (e: React.MouseEvent<HTMLVideoElement>) => {
      const video = videoRef.current
      if (!video) return

      // Chromium fullscreen video has its own click-to-toggle behavior.
      // Running our toggle on top of that causes a double-toggle flicker.
      if (document.fullscreenElement === video) {
        return
      }

      e.preventDefault()
      togglePlay()
    },
    [togglePlay]
  )

  // Global spacebar shortcut for play/pause
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable
      ) {
        return
      }

      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault()
        togglePlay()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [togglePlay])

  const skip = useCallback(
    (seconds: number) => {
      if (videoRef.current) {
        const newTime = Math.max(0, Math.min(duration, position.get() + seconds))
        queuedSeekRef.current = null
        videoRef.current.currentTime = newTime
        setCurrentTime(newTime)
        updateLoopIntent(newTime)

        if (isPlaying) {
          startAudioPlayback(newTime)
        }
      }
    },
    [position, setCurrentTime, duration, isPlaying, startAudioPlayback, updateLoopIntent]
  )

  const skipFrame = useCallback(
    (direction: 'back' | 'forward') => {
      if (videoRef.current && resolvedMetadata.fps > 0) {
        const frameTime = 1 / resolvedMetadata.fps
        const adjustment = direction === 'forward' ? frameTime : -frameTime
        const newTime = Math.max(0, Math.min(duration, position.get() + adjustment))
        queuedSeekRef.current = null
        videoRef.current.currentTime = newTime
        setCurrentTime(newTime)
        updateLoopIntent(newTime)

        if (isPlaying) {
          startAudioPlayback(newTime)
        }
      }
    },
    [
      position,
      setCurrentTime,
      duration,
      resolvedMetadata.fps,
      isPlaying,
      startAudioPlayback,
      updateLoopIntent,
    ]
  )

  const seek = useCallback(
    (time: number) => {
      if (videoRef.current) {
        const newTime = Math.max(0, Math.min(duration, time))
        queuedSeekRef.current = null
        videoRef.current.currentTime = newTime
        setCurrentTime(newTime)
        updateLoopIntent(newTime)

        if (isPlaying) {
          startAudioPlayback(newTime)
        }
      }
    },
    [setCurrentTime, duration, isPlaying, startAudioPlayback, updateLoopIntent]
  )

  // Chromium abandons a running seek when the next one starts. Dragging moves faster than a clip can
  // seek, so without waiting for each picture none would show until the mouse rests.
  const scrub = useCallback(
    (time: number) => {
      const video = videoRef.current
      if (!video) return
      const newTime = Math.max(0, Math.min(duration, time))
      if (video.seeking) {
        queuedSeekRef.current = newTime
      } else {
        queuedSeekRef.current = null
        video.currentTime = newTime
        if (isPlaying) startAudioPlayback(newTime)
      }
      // Not setCurrentTime(): see isScrubbingRef. The drag settles where it ends.
      position.set(newTime)
      updateLoopIntent(newTime)
    },
    [position, duration, isPlaying, startAudioPlayback, updateLoopIntent]
  )

  const lazyExtractTracks = useCallback(
    async (indices: number[]) => {
      const missing = indices.filter(idx => !audioTrackUrls[idx])
      if (missing.length === 0 || !window.electronAPI?.extractAudioTracks) return
      setIsLoadingBackupTrack(true)
      try {
        const result = await window.electronAPI.extractAudioTracks(clip.id, clip.path, {
          trackIndices: missing,
        })
        if (!result.error) {
          setAudioTrackUrls(prev => {
            const next = { ...prev }
            if (result.tracks) {
              for (const [k, v] of Object.entries(result.tracks)) {
                const num = Number(k)
                if (Number.isInteger(num) && typeof v === 'string' && v.trim()) {
                  next[num] = v
                }
              }
            }
            if (!next[1] && result.track1) next[1] = result.track1
            if (!next[2] && result.track2) next[2] = result.track2
            return next
          })
        }
      } catch (error) {
        console.error('Failed to lazily extract audio track(s):', error)
      } finally {
        setIsLoadingBackupTrack(false)
      }
    },
    [audioTrackUrls, clip.id, clip.path]
  )

  const handleToggleTrackEnabled = useCallback(
    (trackIndex: number, enabled: boolean) => {
      const target = editorTracks.find(t => t.index === trackIndex)
      if (!target) return

      // If turning on a per-app track while System Backup is active, switch back to per-app mode cleanly
      if (
        enabled &&
        isPerAppClip &&
        audioMode === 'system-backup' &&
        (target.role === 'game' || target.role === 'custom')
      ) {
        setAudioMode('per-app')
        setEditorTracks(prev =>
          prev.map(t => {
            if (t.role === 'system-backup') return { ...t, enabled: false, muted: true }
            if (t.index === trackIndex) return { ...t, enabled: true, muted: false }
            return t
          })
        )
        void lazyExtractTracks([trackIndex])
        return
      }

      setEditorTracks(prev => prev.map(t => (t.index === trackIndex ? { ...t, enabled } : t)))
      if (enabled && !audioTrackUrls[trackIndex]) {
        void lazyExtractTracks([trackIndex])
      }
    },
    [audioMode, audioTrackUrls, editorTracks, isPerAppClip, lazyExtractTracks]
  )

  const handleToggleTrackMute = useCallback((trackIndex: number) => {
    setEditorTracks(prev => prev.map(t => (t.index === trackIndex ? { ...t, muted: !t.muted } : t)))
  }, [])

  const handleTrackVolumeChange = useCallback((trackIndex: number, newVolume: number) => {
    setEditorTracks(prev =>
      prev.map(t =>
        t.index === trackIndex
          ? { ...t, volume: newVolume, muted: newVolume > 0 && t.muted ? false : t.muted }
          : t
      )
    )
  }, [])

  const handleToggleSystemBackup = useCallback(
    (useBackup: boolean) => {
      if (!isPerAppClip) return
      if (useBackup) {
        setAudioMode('system-backup')
        setEditorTracks(prev =>
          prev.map(t => {
            if (t.role === 'system-backup') return { ...t, enabled: true, muted: false }
            if (t.role === 'game' || t.role === 'custom') return { ...t, muted: true }
            return t
          })
        )
        void lazyExtractTracks([1])
      } else if (hasAnyPerAppAudio) {
        setAudioMode('per-app')
        const perAppIndices: number[] = []
        setEditorTracks(prev =>
          prev.map(t => {
            if (t.role === 'system-backup') return { ...t, enabled: false, muted: true }
            if ((t.role === 'game' || t.role === 'custom') && t.hasAudio !== false) {
              perAppIndices.push(t.index)
              return { ...t, enabled: true, muted: false }
            }
            return t
          })
        )
        void lazyExtractTracks(perAppIndices)
      }
    },
    [hasAnyPerAppAudio, isPerAppClip, lazyExtractTracks]
  )

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      void videoRef.current?.requestFullscreen()
    } else {
      void document.exitFullscreen()
    }
  }, [])

  // Timeline interactions
  const handleTimelineClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!timelineRef.current || isDragging) return

      const rect = timelineRef.current.getBoundingClientRect()
      const x = e.clientX - rect.left
      const percentage = Math.max(0, Math.min(1, x / rect.width))
      const time = percentage * safeDuration

      seek(time)
    },
    [isDragging, safeDuration, seek]
  )

  const handleMarkerDragStart = useCallback((marker: 'start' | 'end') => {
    isTrimEndFromMetadataRef.current = true
    setIsDragging(marker)
  }, [])

  const handlePlayheadDragStart = useCallback(() => {
    isScrubbingRef.current = true
    setIsDragging('playhead')
  }, [])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging || !timelineRef.current) return

      const rect = timelineRef.current.getBoundingClientRect()
      const x = e.clientX - rect.left
      const percentage = Math.max(0, Math.min(1, x / rect.width))
      const time = percentage * safeDuration

      if (isDragging === 'start') {
        setTrimStart(Math.min(clampedTrimEnd - minTrimLength, Math.max(0, time)))
      } else if (isDragging === 'end') {
        setTrimEnd(Math.max(clampedTrimStart + minTrimLength, Math.min(safeDuration, time)))
      } else if (isDragging === 'playhead') {
        scrub(time)
      }
    }

    const handleMouseUp = () => {
      if (isScrubbingRef.current) {
        isScrubbingRef.current = false
        // Now the editor learns where the playhead is, and saves it.
        setSettledTime(position.get())
      }
      setIsDragging(null)
    }

    if (isDragging) {
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    }

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [clampedTrimEnd, clampedTrimStart, isDragging, minTrimLength, position, safeDuration, scrub])

  // Add tag
  const handleAddTag = useCallback(() => {
    if (newTag.trim() && !tags.includes(newTag.trim())) {
      setTags([...tags, newTag.trim()])
      setNewTag('')
    }
  }, [newTag, tags])

  // Remove tag
  const handleRemoveTag = useCallback(
    (tagToRemove: string) => {
      setTags(tags.filter(tag => tag !== tagToRemove))
    },
    [tags]
  )

  // Delete clip
  const handleDeleteClip = useCallback(async () => {
    if (deletingRef.current) return
    deletingRef.current = true
    setDeleteError(null)
    setIsDeleting(true)
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = null
    }
    releaseAudioPlayback()
    setAudioTrackUrls({})
    stopFrameLoop()
    const video = videoRef.current
    const resumeAt = video?.currentTime ?? position.get()
    if (video) releaseVideo(video)
    try {
      const result = await window.electronAPI.deleteClip(clip.id)
      if (!result.success) throw new Error('The clip could not be deleted.')
      onClose()
    } catch (error) {
      console.error('Failed to delete clip:', error)
      deletingRef.current = false
      setDeleteError('Could not delete this clip. It may still be in use. Please try again.')
      setAudioExtractionKey(key => key + 1)
      if (video) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = resumeAt
          },
          { once: true }
        )
        setVideoSrc(clipVideoUrl(clip.path, Date.now()))
      }
    } finally {
      setIsDeleting(false)
    }
  }, [clip.id, clip.path, onClose, releaseAudioPlayback, stopFrameLoop, position])

  // Handle export
  const handleExport = useCallback(async () => {
    if (!window.electronAPI?.editor?.exportClip) {
      console.error('Export API not available')
      return
    }

    setIsExporting(true)
    setExportProgress(0)
    setExportStatus('idle')
    setExportNotice(null)

    try {
      // Generate unique filename with timestamp
      const timestamp = new Date().toISOString().split(':').join('-').replace('.', '-').slice(0, -1)
      const baseFilename = clip.filename.replace(/\.mp4$/i, '')
      const exportFilename = `${baseFilename}_export_${timestamp}.mp4`

      const t1 = editorTracks.find(t => t.index === 1)
      const t2 = editorTracks.find(t => t.index === 2)
      const exportAudioTracks = editorTracks.map(t => ({
        index: t.index,
        enabled: isTrackEffectivelyEnabled(t) && !t.muted,
        volume: t.muted ? 0 : t.volume,
      }))

      // Export to fixed location: ClipVault/exported-clips/
      activeExport.current = exportFilename
      const exportResult = await window.electronAPI.editor.exportClip({
        clipPath: clip.path,
        exportFilename,
        trimStart,
        trimEnd,
        audioTrack1: t1 ? isTrackEffectivelyEnabled(t1) && !t1.muted : false,
        audioTrack2: t2 ? isTrackEffectivelyEnabled(t2) && !t2.muted : false,
        audioTrack1Volume: t1 && !t1.muted ? t1.volume : 0,
        audioTrack2Volume: t2 && !t2.muted ? t2.volume : 0,
        audioTracks: exportAudioTracks,
        targetSizeMB,
        exportCodec,
        exportFps: exportFps !== 'original' ? exportFps : undefined,
        exportResolution: exportResolution !== 'original' ? exportResolution : undefined,
      })

      if (exportResult.success) {
        setExportProgress(100)
        setExportStatus('success')
        setExportNotice(exportResult.notice ?? null)
        // Pause editor playback before showing preview
        if (videoRef.current) {
          videoRef.current.pause()
        }
        // Show export preview window for easy sharing
        if (exportResult.filePath) {
          void window.electronAPI.showExportPreview?.(exportResult.filePath)
        }
        setTimeout(() => {
          setIsExporting(false)
          setExportProgress(0)
          setExportStatus('idle')
        }, 2000)
      } else {
        setExportStatus('error')
        setExportNotice(exportResult.error ?? null)
        setTimeout(() => {
          setIsExporting(false)
          setExportProgress(0)
          setExportStatus('idle')
        }, 3000)
      }
    } catch (error) {
      console.error('Export failed:', error)
      setExportStatus('error')
      setTimeout(() => {
        setIsExporting(false)
        setExportProgress(0)
        setExportStatus('idle')
      }, 3000)
    } finally {
      activeExport.current = null
    }
  }, [
    clip.path,
    clip.filename,
    trimStart,
    trimEnd,
    editorTracks,
    isTrackEffectivelyEnabled,
    targetSizeMB,
    exportCodec,
    exportFps,
    exportResolution,
  ])

  // Tolerance for floating-point imprecision when comparing trim markers against duration
  const TRIM_EPSILON = 0.1

  // Check if trim markers differ from the full clip (i.e. user has trimmed)
  const hasTrimRange =
    trimStart > TRIM_EPSILON || (duration > 0 && trimEnd < duration - TRIM_EPSILON)

  const handleTrimInPlace = useCallback(async () => {
    if (!window.electronAPI?.editor?.trimInPlace) {
      console.error('Trim in place API not available')
      return
    }

    if (trimmingRef.current) return
    trimmingRef.current = true
    setTrimError(null)
    setShowTrimConfirm(false)
    setIsTrimming(true)
    setTrimProgress(0)

    const resumeAt = videoRef.current?.currentTime ?? position.get()

    try {
      // Flush edits before the file and its timeline change.
      if (!(await flushPendingEditorState())) throw new Error('Could not save edits')
      // Stop all playback before trimming
      setIsPlaying(false)
      releaseAudioPlayback()
      setAudioTrackUrls({})
      stopFrameLoop()
      if (videoRef.current) {
        videoRef.current.pause()
        videoRef.current.removeAttribute('src')
        videoRef.current.load()
      }

      const result = await window.electronAPI.editor.trimInPlace({
        clipId: clip.id,
        clipPath: clip.path,
        trimStart,
        trimEnd,
      })

      if (!result.success) throw new Error('The clip could not be trimmed.')
      if (result.success) {
        if (result.warning) setTrimError(result.warning)
        setResolvedMetadata(previous => ({ ...previous, duration: result.newDuration }))
        // Reset trim markers to new full range
        setTrimStart(0)
        setTrimEnd(result.newDuration)
        setDuration(result.newDuration)
        setCurrentTime(0)

        // Force video element to reload with fresh file
        setVideoSrc(clipVideoUrl(clip.path, Date.now()))

        // Notify library of changes
        if (onSave) {
          onSave(clip.id, {
            ...buildEditorMetadata(),
            trim: { start: 0, end: result.newDuration },
            playheadPosition: 0,
            lastModified: new Date().toISOString(),
          })
        }

        // Clear audio caches and trigger re-extraction
        setAudioTrackUrls({})
        hasRetriedAudioDecodeRef.current = false
        forceAudioReextractRef.current = true
        setAudioExtractionKey(k => k + 1)
      }
    } catch (error) {
      console.error('Trim in place failed:', error)
      // Restore video source so the user doesn't see a blank player
      setTrimError('Could not trim this clip. It may still be in use. Please try again.')
      const video = videoRef.current
      if (video) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = resumeAt
          },
          { once: true }
        )
        setVideoSrc(clipVideoUrl(clip.path, Date.now()))
      }
      setAudioExtractionKey(key => key + 1)
    } finally {
      trimmingRef.current = false
      setIsTrimming(false)
      setTrimProgress(0)
    }
  }, [
    clip.id,
    clip.path,
    trimStart,
    trimEnd,
    buildEditorMetadata,
    releaseAudioPlayback,
    stopFrameLoop,
    flushPendingEditorState,
    position,
    setCurrentTime,
    onSave,
  ])

  return (
    <div className="flex h-full flex-col bg-background-primary">
      {/* Header */}
      <div className="window-titlebar flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border bg-background-secondary px-6">
        <div className="flex min-w-[18rem] flex-1 items-center gap-4">
          <button
            onClick={onClose}
            disabled={isTrimming || isDeleting}
            aria-label="Back to library"
            className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
          >
            <X className="h-5 w-5" />
          </button>
          <div className="flex shrink-0 items-center gap-1 rounded-lg border border-border bg-background-secondary p-1">
            <button
              type="button"
              onClick={() => {
                void handleNavigateClip('previous')
              }}
              disabled={!previousClip || isTrimming || isDeleting}
              className="rounded-md p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-muted"
              aria-label={
                previousClip
                  ? `Previous clip: ${previousClip.clip.filename.replace(/\.mp4$/i, '')}`
                  : 'Previous clip'
              }
              title={
                previousClip
                  ? `Previous clip: ${previousClip.clip.filename.replace(/\.mp4$/i, '')}`
                  : 'No previous clip in current filtered list'
              }
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                void handleNavigateClip('next')
              }}
              disabled={!nextClip || isTrimming || isDeleting}
              className="rounded-md p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-muted"
              aria-label={
                nextClip
                  ? `Next clip: ${nextClip.clip.filename.replace(/\.mp4$/i, '')}`
                  : 'Next clip'
              }
              title={
                nextClip
                  ? `Next clip: ${nextClip.clip.filename.replace(/\.mp4$/i, '')}`
                  : 'No next clip in current filtered list'
              }
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <div className="min-w-0">
            <h2 className="truncate font-semibold text-text-primary" title={clip.filename}>
              {clip.filename.replace(/\.mp4$/i, '')}
            </h2>
            <p className="truncate text-xs text-text-muted">
              {hasResolvedDimensions
                ? `${resolvedMetadata.width}x${resolvedMetadata.height}`
                : 'Resolution pending'}
              {' • '}
              {hasResolvedFps ? `${Math.round(resolvedMetadata.fps)}fps` : 'FPS pending'}
              {' • '}
              {hasResolvedBitrate
                ? `${Math.round(resolvedMetadata.bitrate / 1000)}kbps`
                : 'Bitrate pending'}
            </p>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2">
          {/* Tags. The list scrolls sideways when the window is too narrow for all of them. */}
          <div className="mr-2 flex min-w-0 items-center gap-1">
            {tags.length > 0 && (
              <div className="flex min-w-0 items-center gap-1 overflow-x-auto pr-3 [mask-image:linear-gradient(to_left,transparent,black_1rem)] [scrollbar-width:none]">
                {tags.map(tag => (
                  <span
                    key={tag}
                    className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-accent-primary/10 px-2 py-1 text-xs text-accent-primary"
                  >
                    <span className="max-w-[9rem] truncate" title={tag}>
                      {tag}
                    </span>
                    <button
                      onClick={() => handleRemoveTag(tag)}
                      aria-label={`Remove tag ${tag}`}
                      className="hover:text-red-400"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="relative shrink-0">
              <input
                type="text"
                value={newTag}
                onChange={e => setNewTag(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleAddTag()}
                placeholder="+ tag"
                className="input w-20 py-1 text-xs"
              />
            </div>
          </div>

          {/* Game */}
          <button
            type="button"
            onClick={() => setIsEditingGame(true)}
            className={`flex shrink-0 items-center gap-1 rounded-lg px-2 py-2 transition-colors ${
              game
                ? 'text-purple-400 hover:bg-purple-400/10'
                : 'text-text-muted hover:bg-background-tertiary hover:text-text-primary'
            }`}
            title={game ? `Game: ${game}` : 'Add game tag'}
          >
            <Gamepad2 className="h-4 w-4" />
            {game && <span className="max-w-[100px] truncate text-xs">{game}</span>}
          </button>

          {/* Favorite */}
          <button
            onClick={() => setIsFavorite(!isFavorite)}
            className={`shrink-0 rounded-lg p-2 transition-colors ${
              isFavorite
                ? 'text-yellow-500 hover:bg-yellow-500/10'
                : 'text-text-muted hover:bg-background-tertiary hover:text-text-primary'
            }`}
            title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          >
            <Star className="h-4 w-4" fill={isFavorite ? 'currentColor' : 'none'} />
          </button>

          {/* Delete */}
          <button
            onClick={() => setShowDeleteConfirm(true)}
            className="shrink-0 rounded-lg p-2 text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500"
            title="Delete clip"
            disabled={isTrimming || isDeleting}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Video Area */}
        <div className="flex flex-1 flex-col gap-4 p-6">
          {/* Video Player */}
          <div className="relative flex flex-1 items-center justify-center overflow-hidden rounded-xl bg-black">
            <video
              ref={videoRef}
              src={videoSrc}
              className="max-h-full max-w-full cursor-pointer"
              onClick={handleVideoClick}
              onError={handleVideoError}
              onLoadedMetadata={() => {
                const video = videoRef.current
                if (
                  video &&
                  video.duration &&
                  video.duration !== Infinity &&
                  !isVideoDurationSetRef.current
                ) {
                  const videoDuration = video.duration
                  syncTimelineBounds(videoDuration, {
                    forceTrimEnd: !isTrimEndFromMetadataRef.current,
                  })
                  isVideoDurationSetRef.current = true
                  console.log('[Editor] Synced duration from video metadata:', videoDuration)
                }
              }}
              playsInline
              muted // Video is muted, audio comes from Web Audio API
            />

            {audioError && (
              <p
                role="alert"
                className="absolute left-4 top-4 rounded-lg bg-black/80 p-3 text-sm text-red-400"
              >
                {audioError}
              </p>
            )}
            {/* Audio loading indicator */}
            {isLoadingAudio && (
              <div className="absolute right-4 top-4 flex items-center gap-2 rounded-lg bg-black/60 px-3 py-1.5 text-xs text-text-secondary">
                <Loader2 className="h-3 w-3 animate-spin" />
                Extracting audio...
              </div>
            )}
          </div>

          {/* Timeline */}
          <div className="flex flex-col gap-6 rounded-xl bg-background-secondary p-5">
            {/* Time display */}
            <div className="flex items-center justify-between text-sm">
              <PlaybackClock position={position} />
              <span className="font-mono text-text-muted">{formatTime(duration)}</span>
            </div>

            {/* Timeline bar */}
            <div
              ref={timelineRef}
              className="relative flex-1 cursor-pointer px-2 py-2"
              onClick={handleTimelineClick}
            >
              {/* Background track */}
              <div className="absolute inset-y-0 left-0 right-0 rounded-full bg-background-tertiary" />

              {/* Cut region - before trim start (grayed out) */}
              <div
                className="absolute bottom-0 top-0 rounded-l-full bg-text-muted/20"
                style={{ left: '0%', width: `${(clampedTrimStart / safeDuration) * 100}%` }}
              />

              {/* Cut region - after trim end (grayed out) */}
              <div
                className="absolute bottom-0 top-0 rounded-r-full bg-text-muted/20"
                style={{ left: `${(clampedTrimEnd / safeDuration) * 100}%`, right: '0%' }}
              />

              {/* Trim region */}
              <div
                className="absolute inset-y-0 rounded-full bg-accent-primary/20"
                style={{
                  left: `${(clampedTrimStart / safeDuration) * 100}%`,
                  right: `${100 - (clampedTrimEnd / safeDuration) * 100}%`,
                }}
              />

              {/* Playhead - full height, vertically centered */}
              <Playhead
                position={position}
                duration={safeDuration}
                onDragStart={handlePlayheadDragStart}
              />

              {/* Start trim marker - pin style extending above */}
              <div
                className="absolute bottom-0 w-1 cursor-ew-resize bg-accent-primary transition-all hover:w-1.5"
                style={{
                  left: `${(clampedTrimStart / safeDuration) * 100}%`,
                  height: '200%',
                  top: '-100%',
                }}
                onMouseDown={e => {
                  e.stopPropagation()
                  handleMarkerDragStart('start')
                }}
              >
                <div className="absolute -top-1.5 left-1/2 h-4 w-4 -translate-x-1/2 rounded-full bg-accent-primary shadow-md" />
              </div>

              {/* End trim marker - pin style extending above */}
              <div
                className="absolute bottom-0 w-1 cursor-ew-resize bg-accent-primary transition-all hover:w-1.5"
                style={{
                  left: `${(clampedTrimEnd / safeDuration) * 100}%`,
                  height: '200%',
                  top: '-100%',
                }}
                onMouseDown={e => {
                  e.stopPropagation()
                  handleMarkerDragStart('end')
                }}
              >
                <div className="absolute -top-1.5 left-1/2 h-4 w-4 -translate-x-1/2 rounded-full bg-accent-primary shadow-md" />
              </div>
            </div>

            {/* Trim info */}
            <div className="flex items-center gap-4 text-xs text-text-muted">
              <span className="flex items-center gap-1">
                <Scissors className="h-3 w-3" />
                Trim: {formatTime(trimStart)} - {formatTime(trimEnd)}
              </span>
              <span>Duration: {formatTime(trimEnd - trimStart)}</span>
            </div>
          </div>

          {/* Playback Controls */}
          <div className="flex h-14 items-center justify-center rounded-xl bg-background-secondary px-4">
            <div className="flex items-center gap-2">
              <button
                onClick={() => skipFrame('back')}
                className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title="Back 1 Frame"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
              <button
                onClick={() => skip(-skipSeconds)}
                className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title={`Back ${skipSeconds} Seconds`}
              >
                <SkipBack className="h-5 w-5" />
              </button>
              <button
                onClick={togglePlay}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-primary transition-colors hover:bg-accent-hover"
              >
                {isPlaying ? (
                  <Pause className="h-5 w-5 text-background-primary" />
                ) : (
                  <Play className="ml-0.5 h-5 w-5 text-background-primary" />
                )}
              </button>
              <button
                onClick={() => skip(skipSeconds)}
                className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title={`Forward ${skipSeconds} Seconds`}
              >
                <SkipForward className="h-5 w-5" />
              </button>
              <button
                onClick={() => skipFrame('forward')}
                className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title="Forward 1 Frame"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
              <div className="mx-2 h-6 w-px bg-border" />
              <button
                onClick={toggleFullscreen}
                className="rounded-lg p-2 text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title="Fullscreen"
              >
                <Maximize className="h-5 w-5" />
              </button>
            </div>
          </div>
        </div>

        {/* Sidebar */}
        <div className="flex w-80 flex-col gap-6 overflow-y-auto border-l border-border bg-background-secondary p-6">
          {/* Audio Tracks */}
          <div>
            <h3 className="mb-3 flex items-center gap-2 text-sm font-medium text-text-primary">
              <Layers className="h-4 w-4" />
              Audio Tracks
            </h3>
            <div className="space-y-2">
              {(() => {
                const renderTrackIcon = (track: ClipAudioTrackMetadata) => {
                  if (track.role === 'game')
                    return <Gamepad2 className="h-3.5 w-3.5 shrink-0 text-accent-primary" />
                  if (track.role === 'microphone')
                    return <Mic className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  if (track.id === 'voice')
                    return <Headphones className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  if (track.id === 'music')
                    return <Music className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  if (track.id === 'browser')
                    return <Globe className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  return <Volume2 className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                }

                // Visible primary tracks:
                // - Classic clip: Track 1 (Desktop Audio) + Track 2 (Microphone)
                // - Per-App clip: Active per-app tracks (hasAudio !== false) + Microphone
                const visibleMainTracks = isPerAppClip
                  ? [
                      ...activePerAppTracks,
                      ...(micTrack && micTrack.hasAudio !== false ? [micTrack] : []),
                    ]
                  : editorTracks

                return visibleMainTracks.map(track => {
                  const effectiveEnabled = isTrackEffectivelyEnabled(track)
                  const trackSrc = audioTrackUrls[track.index]
                  const subtitle = track.role === 'custom' ? formatAppSubtitle(track.apps) : ''
                  const showSubtitle =
                    subtitle.length > 0 && subtitle.toLowerCase() !== track.label.toLowerCase()

                  return (
                    <div
                      key={track.index}
                      className={`rounded-lg p-3 ring-1 ring-inset ring-white/[0.04] transition-opacity ${
                        effectiveEnabled
                          ? 'bg-background-tertiary'
                          : 'bg-background-tertiary/50 opacity-70'
                      }`}
                    >
                      <label className="flex cursor-pointer items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={effectiveEnabled}
                          onChange={e => handleToggleTrackEnabled(track.index, e.target.checked)}
                          className="h-4 w-4 accent-accent-primary"
                        />
                        {renderTrackIcon(track)}
                        <div className="min-w-0 flex-1">
                          <div
                            className={`truncate text-sm font-medium ${
                              effectiveEnabled ? 'text-text-primary' : 'text-text-muted'
                            }`}
                          >
                            {track.label}
                          </div>
                          {showSubtitle && (
                            <div className="truncate text-[11px] text-text-muted">{subtitle}</div>
                          )}
                        </div>
                      </label>
                      {(trackSrc || effectiveEnabled) && (
                        <div className="mt-2 flex items-center gap-2">
                          <button
                            onClick={() => handleToggleTrackMute(track.index)}
                            disabled={!effectiveEnabled}
                            aria-label={`${track.muted ? 'Unmute' : 'Mute'} ${track.label}`}
                            title={track.muted ? 'Unmute' : 'Mute'}
                            className={`rounded p-1 transition-colors hover:bg-background-primary ${
                              effectiveEnabled
                                ? 'text-text-muted hover:text-text-primary'
                                : 'cursor-not-allowed text-text-muted/50'
                            }`}
                          >
                            {!effectiveEnabled || track.muted || track.volume === 0 ? (
                              <VolumeX className="h-3 w-3" />
                            ) : (
                              <Volume2 className="h-3 w-3" />
                            )}
                          </button>
                          <input
                            type="range"
                            min="0"
                            max="1"
                            step="0.0025"
                            value={gainToSlider(track.muted ? 0 : track.volume)}
                            onChange={e =>
                              handleTrackVolumeChange(
                                track.index,
                                sliderToGain(parseFloat(e.target.value))
                              )
                            }
                            disabled={!effectiveEnabled}
                            aria-label={`${track.label} volume`}
                            aria-valuetext={formatGainPercent(track.muted ? 0 : track.volume)}
                            title="Middle is 100%, the end boosts to 500%"
                            className="flex-1 accent-accent-primary disabled:opacity-50"
                          />
                          <span className="w-9 shrink-0 text-right text-[11px] tabular-nums text-text-muted">
                            {formatGainPercent(track.muted ? 0 : track.volume)}
                          </span>
                        </div>
                      )}
                    </div>
                  )
                })
              })()}

              {/* System Audio (Backup) switch for per-app multi-track clips */}
              {isPerAppClip && systemBackupTrack && (
                <div
                  className={`mt-3 rounded-lg border p-3 transition-colors ${
                    audioMode === 'system-backup'
                      ? 'border-accent-primary/50 bg-accent-primary/10'
                      : 'border-border bg-background-tertiary/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <ShieldCheck
                        className={`h-3.5 w-3.5 shrink-0 ${
                          audioMode === 'system-backup' ? 'text-accent-primary' : 'text-text-muted'
                        }`}
                      />
                      <span className="truncate text-xs font-medium text-text-secondary">
                        System Audio (Backup)
                      </span>
                    </div>
                    <label className="relative inline-flex shrink-0 cursor-pointer items-center">
                      <input
                        type="checkbox"
                        checked={audioMode === 'system-backup'}
                        disabled={!hasAnyPerAppAudio && audioMode === 'system-backup'}
                        onChange={e => handleToggleSystemBackup(e.target.checked)}
                        aria-label="Use System Audio (Backup) instead of per-app tracks"
                        className="peer sr-only"
                      />
                      <div className="relative h-5 w-9 rounded-full bg-accent-disabled after:absolute after:left-[2px] after:top-[2px] after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-all peer-checked:bg-accent-primary peer-checked:after:left-[18px] peer-disabled:opacity-60" />
                    </label>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-snug text-text-muted">
                    {!hasAnyPerAppAudio
                      ? 'No per-app tracks had audio in this clip — full system backup enabled automatically.'
                      : audioMode === 'system-backup'
                        ? 'Using full desktop mix (per-app tracks muted to prevent double audio).'
                        : 'Full desktop safety net. Turn on to mute per-app tracks and use system audio instead.'}
                  </p>
                  {audioMode === 'system-backup' && (
                    <div className="mt-2 flex items-center gap-2">
                      {isLoadingBackupTrack && !audioTrackUrls[1] ? (
                        <div className="flex items-center gap-1.5 text-[11px] text-text-muted">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Loading backup track...
                        </div>
                      ) : (
                        <>
                          <button
                            onClick={() => handleToggleTrackMute(1)}
                            aria-label={`${systemBackupTrack.muted ? 'Unmute' : 'Mute'} System Audio (Backup)`}
                            title={systemBackupTrack.muted ? 'Unmute' : 'Mute'}
                            className="rounded p-1 text-text-muted transition-colors hover:bg-background-primary hover:text-text-primary"
                          >
                            {systemBackupTrack.muted || systemBackupTrack.volume === 0 ? (
                              <VolumeX className="h-3 w-3" />
                            ) : (
                              <Volume2 className="h-3 w-3" />
                            )}
                          </button>
                          <input
                            type="range"
                            min="0"
                            max="1"
                            step="0.0025"
                            value={gainToSlider(
                              systemBackupTrack.muted ? 0 : systemBackupTrack.volume
                            )}
                            onChange={e =>
                              handleTrackVolumeChange(1, sliderToGain(parseFloat(e.target.value)))
                            }
                            aria-label="System Audio (Backup) volume"
                            aria-valuetext={formatGainPercent(
                              systemBackupTrack.muted ? 0 : systemBackupTrack.volume
                            )}
                            title="Middle is 100%, the end boosts to 500%"
                            className="flex-1 accent-accent-primary"
                          />
                          <span className="w-9 shrink-0 text-right text-[11px] tabular-nums text-text-muted">
                            {formatGainPercent(
                              systemBackupTrack.muted ? 0 : systemBackupTrack.volume
                            )}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
            {editorTracks.some(
              t =>
                (t.role !== 'system-backup' || audioMode === 'system-backup') &&
                t.hasAudio !== false &&
                (!isTrackEffectivelyEnabled(t) || t.muted)
            ) && (
              <p className="mt-2 text-xs text-amber-400/90">
                Muted or disabled tracks are excluded from export
              </p>
            )}
          </div>

          {/* Export Preview */}
          <div className="mt-auto border-t border-border pt-6">
            <h3 className="mb-3 flex items-center gap-2 text-sm font-medium text-text-primary">
              <Settings2 className="h-4 w-4" />
              Export Preview
            </h3>
            <div className="space-y-2 text-sm text-text-muted">
              <div className="flex justify-between">
                <span>Original Duration</span>
                <span className="text-text-secondary">{formatTime(duration)}</span>
              </div>
              <div className="flex justify-between">
                <span>Trimmed Duration</span>
                <span className="text-accent-primary">{formatTime(trimEnd - trimStart)}</span>
              </div>
              <div className="flex justify-between">
                <span>Audio Tracks</span>
                <span className="text-text-secondary">
                  {
                    editorTracks.filter(
                      t => isTrackEffectivelyEnabled(t) && !t.muted && t.volume > 0
                    ).length
                  }{' '}
                  active
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Compression</span>
                <select
                  value={exportCodec}
                  onChange={e => setExportCodec(e.target.value === 'av1' ? 'av1' : 'h264')}
                  disabled={isExporting || targetSizeMB === 'original'}
                  className="w-[10.5rem] min-w-0 rounded-md bg-background-tertiary px-2 py-1 text-sm text-text-secondary disabled:opacity-50"
                >
                  <option value="h264">H.264 · Compatible</option>
                  <option value="av1">AV1 · Better quality</option>
                </select>
              </div>
              <p className="text-xs text-text-muted">
                {targetSizeMB === 'original'
                  ? 'Keep original copies the recording without recompressing it.'
                  : 'Discord accepts both. AV1 takes longer on graphics cards without AV1 encoding.'}
              </p>
              <div className="flex items-center justify-between">
                <span>FPS</span>
                <select
                  value={exportFps}
                  onChange={e => {
                    const v = e.target.value
                    setExportFps(v === 'original' ? 'original' : Number(v))
                  }}
                  disabled={isExporting || !hasResolvedFps}
                  className="w-[10.5rem] min-w-0 rounded-md bg-background-tertiary px-2 py-1 text-sm text-text-secondary"
                >
                  <option value="original">
                    {hasResolvedFps
                      ? `Original (${Math.round(resolvedMetadata.fps)})`
                      : 'Original (Unknown)'}
                  </option>
                  {[30, 60, 120, 144]
                    .filter(fps => fps <= Math.round(resolvedMetadata.fps))
                    .map(fps => (
                      <option key={fps} value={String(fps)}>
                        {fps}
                      </option>
                    ))}
                </select>
              </div>
              <div className="flex items-center justify-between">
                <span>Resolution</span>
                <select
                  value={exportResolution}
                  onChange={e => setExportResolution(e.target.value)}
                  disabled={isExporting || !hasResolvedDimensions}
                  className="w-[10.5rem] min-w-0 rounded-md bg-background-tertiary px-2 py-1 text-sm text-text-secondary"
                >
                  <option value="original">
                    {hasResolvedDimensions
                      ? `Original (${resolvedMetadata.width}x${resolvedMetadata.height})`
                      : 'Original (Unknown)'}
                  </option>
                  {[
                    { label: '720p', value: '1280x720', w: 1280, h: 720 },
                    { label: '1080p', value: '1920x1080', w: 1920, h: 1080 },
                    { label: '1440p', value: '2560x1440', w: 2560, h: 1440 },
                    { label: '4K', value: '3840x2160', w: 3840, h: 2160 },
                  ]
                    .filter(r => r.w <= resolvedMetadata.width && r.h <= resolvedMetadata.height)
                    .map(r => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                </select>
              </div>
            </div>
            {exportNotice && <p className="mt-3 text-xs text-amber-400/90">{exportNotice}</p>}
            <div className="relative mt-4 flex gap-2">
              <button
                onClick={handleExport}
                disabled={isExporting}
                className={`btn-primary flex flex-1 items-center justify-center gap-2 ${
                  isExporting
                    ? 'hover:bg-accent-primary disabled:cursor-default disabled:opacity-100'
                    : ''
                } ${
                  exportStatus === 'success'
                    ? 'bg-green-700 text-white hover:bg-green-700'
                    : exportStatus === 'error'
                      ? 'bg-red-600 text-white hover:bg-red-600'
                      : ''
                }`}
              >
                {isExporting ? (
                  <>
                    {exportStatus === 'idle' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : exportStatus === 'success' ? (
                      <CheckCircle className="h-4 w-4" />
                    ) : (
                      <AlertCircle className="h-4 w-4" />
                    )}
                    {exportStatus === 'idle' && exportProgress > 0
                      ? `Exporting... ${Math.round(exportProgress)}%`
                      : exportStatus === 'idle'
                        ? 'Exporting...'
                        : exportStatus === 'success'
                          ? 'Export Complete!'
                          : 'Export Failed'}
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" />
                    Export
                    {targetSizeMB !== 'original' && (
                      <span className="ml-1 text-xs opacity-80">({targetSizeMB}MB)</span>
                    )}
                  </>
                )}
              </button>
              <div className="relative">
                <button
                  onClick={e => {
                    e.stopPropagation()
                    setShowSizeDropdown(!showSizeDropdown)
                  }}
                  disabled={isExporting}
                  className={`btn-secondary flex h-full items-center gap-1 px-3 ${
                    isExporting ? 'cursor-not-allowed opacity-80' : ''
                  }`}
                  title="Select export size target"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
                {showSizeDropdown && (
                  <div
                    onClick={e => e.stopPropagation()}
                    className="absolute bottom-full right-0 z-50 mb-1 w-52 rounded-lg border border-border bg-background-secondary py-1 shadow-lg"
                  >
                    <button
                      onClick={() => {
                        setTargetSizeMB('original')
                        setShowSizeDropdown(false)
                      }}
                      className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm transition-colors hover:bg-background-tertiary ${
                        targetSizeMB === 'original' ? 'text-accent-primary' : 'text-text-secondary'
                      }`}
                    >
                      <span>Keep original (fast, large)</span>
                      {targetSizeMB === 'original' && <Check className="h-4 w-4" />}
                    </button>
                    <button
                      onClick={() => {
                        setTargetSizeMB(10)
                        setShowSizeDropdown(false)
                      }}
                      className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm transition-colors hover:bg-background-tertiary ${
                        targetSizeMB === 10 ? 'text-accent-primary' : 'text-text-secondary'
                      }`}
                    >
                      <span>Up to 10 MB</span>
                      {targetSizeMB === 10 && <Check className="h-4 w-4" />}
                    </button>
                    <button
                      onClick={() => {
                        setTargetSizeMB(50)
                        setShowSizeDropdown(false)
                      }}
                      className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm transition-colors hover:bg-background-tertiary ${
                        targetSizeMB === 50 ? 'text-accent-primary' : 'text-text-secondary'
                      }`}
                    >
                      <span>Up to 50 MB</span>
                      {targetSizeMB === 50 && <Check className="h-4 w-4" />}
                    </button>
                    <button
                      onClick={() => {
                        setTargetSizeMB(100)
                        setShowSizeDropdown(false)
                      }}
                      className={`flex w-full items-center justify-between px-4 py-2 text-left text-sm transition-colors hover:bg-background-tertiary ${
                        targetSizeMB === 100 ? 'text-accent-primary' : 'text-text-secondary'
                      }`}
                    >
                      <span>Up to 100 MB</span>
                      {targetSizeMB === 100 && <Check className="h-4 w-4" />}
                    </button>
                  </div>
                )}
              </div>
              {/* Sits in the gap below the button so the panel does not jump when it appears */}
              {isExporting && exportProgress > 0 && (
                <div className="absolute inset-x-0 -bottom-2 h-1 overflow-hidden rounded-full bg-background-tertiary">
                  <div
                    className="h-full bg-accent-primary transition-all duration-300"
                    style={{ width: `${exportProgress}%` }}
                  />
                </div>
              )}
            </div>

            {/* Trim Original button - always visible, disabled when no trim range set */}
            <div className="mt-3">
              <button
                type="button"
                onClick={() => setShowTrimConfirm(true)}
                disabled={isTrimming || isExporting || !hasTrimRange}
                className={`flex w-full items-center justify-center gap-2 rounded-lg border border-orange-500/30 bg-orange-500/10 px-4 py-2 text-sm font-medium text-orange-400 transition-colors hover:bg-orange-500/20 ${
                  isTrimming || isExporting || !hasTrimRange ? 'cursor-not-allowed opacity-50' : ''
                }`}
              >
                {isTrimming ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {trimProgress > 0 ? `Trimming... ${Math.round(trimProgress)}%` : 'Trimming...'}
                  </>
                ) : (
                  <>
                    <Scissors className="h-4 w-4" />
                    Trim Original
                  </>
                )}
              </button>
              {trimError && (
                <p role="alert" className="mt-2 text-sm text-red-400">
                  {trimError}
                </p>
              )}
              {isTrimming && trimProgress > 0 && (
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-background-tertiary">
                  <div
                    className="h-full bg-orange-500 transition-all duration-300"
                    style={{ width: `${trimProgress}%` }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-80 rounded-xl border border-border bg-background-secondary p-6 shadow-2xl">
            <h3 className="mb-2 text-lg font-semibold text-text-primary">Delete Clip?</h3>
            <p className="mb-4 text-sm text-text-muted">
              Are you sure you want to delete &quot;{clip.filename}&quot;? This action cannot be
              undone.
            </p>
            {deleteError && (
              <p role="alert" className="mb-4 text-sm text-red-400">
                {deleteError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                disabled={isDeleting}
                onClick={() => setShowDeleteConfirm(false)}
                className="btn-secondary"
              >
                Cancel
              </button>
              <button
                onClick={handleDeleteClip}
                disabled={isDeleting}
                className="rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-600"
              >
                {isDeleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Trim In Place Confirmation Modal */}
      {showTrimConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-96 rounded-xl border border-border bg-background-secondary p-6 shadow-2xl">
            <h3 className="mb-2 text-lg font-semibold text-orange-400">Trim Original?</h3>
            <p className="mb-3 text-sm text-text-muted">
              This will permanently replace the original clip with the trimmed version (
              {formatTime(trimStart)} &ndash; {formatTime(trimEnd)}).
            </p>
            <p className="mb-3 text-sm text-text-muted">
              Fast trimming preserves the original quality and may keep a few seconds before your
              chosen start. Export with a size limit for a precise cut.
            </p>
            <p className="mb-4 text-sm font-medium text-red-400">
              This cannot be undone. The original full-length clip will be lost.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowTrimConfirm(false)}
                className="btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleTrimInPlace}
                className="rounded-lg bg-orange-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-orange-600"
              >
                Trim Original
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Game Tag Editor Modal */}
      <GameTagEditor
        isOpen={isEditingGame}
        onClose={() => setIsEditingGame(false)}
        clip={clip}
        currentGame={game || null}
        onSave={newGame => setGame(newGame || '')}
      />
    </div>
  )
}
