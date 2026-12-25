import React, { useEffect, useRef, useState, memo } from 'react'
import { Play, Clock, HardDrive, Film, Maximize, Gamepad2, Plus, Star, Check } from 'lucide-react'
import type { VideoMetadata } from '../../hooks/useVideoMetadata'
import type { ClipInfo } from '../../types/electron'
import { clipCut, pictureCutMs } from '../../../main/clipCut'
import { releaseVideo } from '../../utils/media'

interface ClipCardProps {
  clip: ClipInfo
  viewMode: 'grid' | 'list'
  formatFileSize: (bytes: number) => string
  formatDate: (dateString: string) => string
  thumbnailUrl?: string
  /** False while `thumbnailUrl` is missing or shows another moment than the clip's cut. */
  isThumbnailCurrent: boolean
  metadata?: VideoMetadata
  clipIndex?: number
  isSelected?: boolean
  showSelection?: boolean
  onGenerateThumbnail: (
    clipId: string,
    videoPath: string,
    cutMs: number
  ) => Promise<string | undefined>
  onFetchMetadata: (clipId: string, videoPath: string) => Promise<VideoMetadata | undefined>
  onOpenEditor?: (clip: ClipInfo, metadata: VideoMetadata) => void
  onCardClick?: (clip: ClipInfo, index: number, event: React.MouseEvent<HTMLDivElement>) => void
  onToggleSelect?: (
    clip: ClipInfo,
    index: number,
    event: React.MouseEvent<HTMLButtonElement>
  ) => void
  onEditGame?: (clip: ClipInfo) => void
  previewSrc?: string
  isPreviewActive?: boolean
  onPreviewStart?: (clipId: string) => void
  onPreviewStop?: (clipId: string) => void
}

// Named after the closest standard size, so 2560x1080 is 1080p and 3440x1440 is 1440p.
const resolutionLabel = (width: number, height: number): string => {
  if (width <= 0 || height <= 0) return 'Unknown'
  const lines = Math.min(width, height)
  return lines >= 2160 ? '4K' : `${lines}p`
}

export const ClipCard: React.FC<ClipCardProps> = memo(
  ({
    clip,
    viewMode,
    formatFileSize,
    formatDate,
    thumbnailUrl,
    isThumbnailCurrent,
    metadata,
    clipIndex,
    isSelected = false,
    showSelection = false,
    onGenerateThumbnail,
    onFetchMetadata,
    onOpenEditor,
    onCardClick,
    onToggleSelect,
    onEditGame,
    previewSrc,
    isPreviewActive = false,
    onPreviewStart,
    onPreviewStop,
  }) => {
    const cardRef = useRef<HTMLDivElement>(null)
    const previewVideoRef = useRef<HTMLVideoElement>(null)
    const [isVisible, setIsVisible] = useState(false)
    const [isPreviewReady, setIsPreviewReady] = useState(false)
    const hasAttemptedRef = useRef(false)
    const timeoutRef = useRef<NodeJS.Timeout | null>(null)
    const observerRef = useRef<IntersectionObserver | null>(null)
    const requestedPicture = useRef<string | null>(null)
    const retryCountRef = useRef(0)
    const maxRetries = 3
    const cutMs = pictureCutMs(clip.metadata)
    const cut = clipCut(clip.metadata, metadata?.duration)
    // The fragment makes the video open at the cut, without showing the clip's beginning first.
    const previewUrl = previewSrc && cut?.start ? `${previewSrc}#t=${cut.start}` : previewSrc

    const restartCut = () => {
      const video = previewVideoRef.current
      if (!video) return
      video.currentTime = cut?.start ?? 0
      void video.play().catch(() => {})
    }

    // A moved cut needs a new picture, however often the last one was tried.
    useEffect(() => {
      retryCountRef.current = 0
    }, [cutMs])

    // Lazy loading with intersection observer
    useEffect(() => {
      const element = cardRef.current
      if (!element) return

      // If we already have both thumbnail and metadata, don't observe
      if (isThumbnailCurrent && metadata) {
        setIsVisible(true)
        return
      }

      observerRef.current = new IntersectionObserver(
        entries => {
          entries.forEach(entry => {
            if (!entry.isIntersecting) {
              if (timeoutRef.current) clearTimeout(timeoutRef.current)
              requestedPicture.current = null
              return
            }
            // Trigger if:
            // 1. Element is intersecting
            // 2. Haven't exceeded max retries
            // 3. Either hasn't attempted yet, or something is still missing (retry). The thumbnail
            //    can arrive first and cancel the timer that was going to load the metadata too.
            if (entry.isIntersecting && retryCountRef.current < maxRetries) {
              const shouldRetry = hasAttemptedRef.current && (!isThumbnailCurrent || !metadata)

              if (!hasAttemptedRef.current || shouldRetry) {
                setIsVisible(true)

                // Load thumbnail and metadata
                timeoutRef.current = setTimeout(async () => {
                  try {
                    // Metadata can finish first and reattach the observer. Only
                    // promote a pending picture on a real return to the viewport.
                    const key = `${clip.path}/${cutMs}`
                    const request = !isThumbnailCurrent && requestedPicture.current !== key
                    if (!request && metadata) return
                    hasAttemptedRef.current = true
                    retryCountRef.current++
                    if (request) requestedPicture.current = key
                    await Promise.all([
                      request
                        ? onGenerateThumbnail(clip.id, clip.path, cutMs).finally(() => {
                            if (requestedPicture.current === key) requestedPicture.current = null
                          })
                        : undefined,
                      metadata ? undefined : onFetchMetadata(clip.id, clip.path),
                    ])
                  } catch (error) {
                    // Log error but allow retry on next visibility
                    console.error(`[ClipCard] Failed to load for ${clip.id}:`, error)
                  }
                }, Math.random() * 100) // Slightly longer stagger

                // Keep observing for retries until we have the thumbnail
                if (isThumbnailCurrent && metadata && observerRef.current) {
                  observerRef.current.unobserve(element)
                }
              }
            }
          })
        },
        {
          threshold: 0,
          rootMargin: '200px', // Larger margin to catch cards earlier
        }
      )

      observerRef.current.observe(element)

      return () => {
        if (timeoutRef.current) {
          clearTimeout(timeoutRef.current)
        }
        if (observerRef.current) {
          observerRef.current.disconnect()
        }
      }
    }, [
      clip.id,
      clip.path,
      cutMs,
      isThumbnailCurrent,
      metadata,
      onGenerateThumbnail,
      onFetchMetadata,
    ])

    useEffect(() => {
      if (!isPreviewActive) {
        setIsPreviewReady(false)
      }

      const video = previewVideoRef.current
      if (!video) return

      if (!isPreviewActive) {
        video.pause()
        video.currentTime = 0
      }
    }, [isPreviewActive])

    useEffect(() => {
      const video = previewVideoRef.current
      if (video && previewUrl && !video.hasAttribute('src')) video.src = previewUrl
      return () => {
        if (video) releaseVideo(video)
      }
    }, [isPreviewActive, previewUrl])

    const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
      if (onCardClick) {
        onCardClick(clip, clipIndex ?? 0, event)
        return
      }
      if (onOpenEditor) {
        // Allow clicking even without full metadata - Editor will load it
        const fallbackMetadata: VideoMetadata = metadata || {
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
        onOpenEditor(clip, fallbackMetadata)
      }
    }

    const handleToggleSelect = (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      if (onToggleSelect) {
        onToggleSelect(clip, clipIndex ?? 0, event)
      }
    }

    const handleGameClick = (e: React.MouseEvent) => {
      e.stopPropagation()
      if (onEditGame) {
        onEditGame(clip)
      }
    }

    const handleMouseEnter = () => {
      if (onPreviewStart) {
        onPreviewStart(clip.id)
      }
    }

    const handleMouseLeave = () => {
      if (onPreviewStop) {
        onPreviewStop(clip.id)
      }
    }

    const isGrid = viewMode === 'grid'
    const selectionLabel = isSelected ? 'Deselect clip' : 'Select clip'

    const formatDuration = (seconds: number): string => {
      const mins = Math.floor(seconds / 60)
      const secs = Math.floor(seconds % 60)
      return `${mins}:${secs.toString().padStart(2, '0')}`
    }

    return (
      <div
        ref={cardRef}
        onClick={handleClick}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className={`card group cursor-pointer overflow-hidden ${
          isSelected ? 'ring-2 ring-accent-primary' : ''
        } ${isGrid ? '' : 'flex items-center gap-4 p-4'}`}
      >
        {/* Thumbnail */}
        <div
          className={`relative overflow-hidden bg-background-tertiary ${
            isGrid ? 'aspect-video' : 'aspect-video w-48 rounded-lg'
          }`}
        >
          {/* Selection checkbox */}
          <button
            type="button"
            onClick={handleToggleSelect}
            aria-label={selectionLabel}
            className={`absolute right-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-md border-2 transition-opacity ${
              isSelected
                ? 'border-accent-primary bg-accent-primary text-background-primary'
                : 'border-white/70 bg-black/60 text-transparent hover:border-white'
            } ${
              showSelection || isSelected
                ? 'pointer-events-auto opacity-100'
                : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100'
            }`}
            title={selectionLabel}
          >
            <Check className="h-4 w-4" strokeWidth={3} />
          </button>

          {/* Thumbnail image or placeholder */}
          {thumbnailUrl ? (
            <img
              src={thumbnailUrl}
              alt={clip.filename}
              className="h-full w-full object-cover"
              loading="lazy"
              onError={e => {
                // Silently handle thumbnail load errors - will show placeholder
                ;(e.target as HTMLImageElement).style.display = 'none'
              }}
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <Film
                className={`h-12 w-12 ${isVisible ? 'animate-pulse text-text-muted' : 'text-text-muted/50'}`}
              />
            </div>
          )}

          {isPreviewActive && previewUrl && (
            <video
              ref={previewVideoRef}
              src={previewUrl}
              className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-150 ${
                isPreviewReady ? 'opacity-100' : 'opacity-0'
              }`}
              muted
              loop={!cut}
              playsInline
              preload="metadata"
              disablePictureInPicture
              onCanPlay={() => {
                setIsPreviewReady(true)
                const video = previewVideoRef.current
                if (video) {
                  void video.play().catch(() => {})
                }
              }}
              onTimeUpdate={event => {
                if (cut?.end && event.currentTarget.currentTime >= cut.end) restartCut()
              }}
              onEnded={restartCut}
              onWaiting={() => setIsPreviewReady(false)}
              onError={() => setIsPreviewReady(false)}
            />
          )}

          {/* Play overlay on hover. Hidden while selecting, when a click picks the clip instead. */}
          {!showSelection && (
            <div
              className={`absolute inset-0 flex items-center justify-center bg-black/50 transition-opacity ${
                isPreviewActive && isPreviewReady
                  ? 'opacity-0'
                  : 'opacity-0 group-hover:opacity-100'
              }`}
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-primary">
                <Play className="ml-1 h-6 w-6 text-background-primary" />
              </div>
            </div>
          )}

          {/* Duration badge */}
          <div className="absolute bottom-2 right-2 rounded bg-black/70 px-2 py-1 text-xs font-medium text-white">
            {metadata ? formatDuration(metadata.duration) : '...'}
          </div>

          {/* Resolution badge */}
          {metadata && (
            <div className="absolute left-2 top-2 flex items-center gap-1 rounded bg-black/70 px-2 py-1 text-xs font-medium text-white">
              <Maximize className="h-3 w-3" />
              {resolutionLabel(metadata.width, metadata.height)}
            </div>
          )}
        </div>

        {/* Info */}
        <div className={`${isGrid ? 'p-4' : 'flex-1'}`}>
          <div className={`flex items-center gap-2 ${isGrid ? 'mb-2' : 'mb-1'}`}>
            <h3
              className={`min-w-0 truncate font-medium text-text-primary ${
                isGrid ? 'flex-1 text-sm' : 'text-base'
              }`}
            >
              {clip.filename.replace('.mp4', '')}
            </h3>
            {clip.metadata?.favorite && (
              <span role="img" aria-label="Favorite" title="Favorite" className="shrink-0">
                <Star className="h-4 w-4 text-yellow-500" fill="currentColor" />
              </span>
            )}
          </div>

          <div
            className={`flex items-center gap-3 text-xs text-text-muted ${isGrid ? '' : 'gap-6'}`}
          >
            <span className="flex items-center gap-1">
              <HardDrive className="h-3 w-3" />
              {formatFileSize(clip.size)}
            </span>
            <span className="flex items-center gap-1">
              <Clock className="h-3 w-3" />
              {formatDate(clip.createdAt)}
            </span>
            {metadata && (
              <span className="flex items-center gap-1">
                <span className="h-1 w-1 rounded-full bg-text-muted" />
                {metadata.fps > 0 ? `${Math.round(metadata.fps)}fps` : 'FPS unknown'}
              </span>
            )}
          </div>

          {/* Game and tags share one row so cards in a row keep the same height */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {clip.metadata?.game ? (
              <button
                onClick={handleGameClick}
                className="inline-flex items-center gap-1 rounded bg-purple-500/10 px-2 py-1 text-xs text-purple-400 transition-colors hover:bg-purple-500/20"
                title="Click to edit game"
              >
                <Gamepad2 className="h-3 w-3" />
                {clip.metadata.game}
              </button>
            ) : (
              <button
                onClick={handleGameClick}
                className="inline-flex items-center gap-1 rounded bg-background-tertiary/50 px-2 py-1 text-xs text-text-muted transition-colors hover:bg-background-tertiary hover:text-text-primary"
                title="Click to add game"
              >
                <Plus className="h-3 w-3" />
                Game
              </button>
            )}
            {clip.metadata?.tags?.map((tag, index) => (
              <span
                key={index}
                title={tag}
                className="max-w-[10rem] truncate rounded bg-accent-primary/10 px-2 py-1 text-xs text-accent-primary"
              >
                {tag}
              </span>
            ))}
          </div>
        </div>
      </div>
    )
  },
  (prevProps, nextProps) => {
    // Custom comparison for memo - only re-render if these change
    return (
      prevProps.clip.id === nextProps.clip.id &&
      prevProps.clip.size === nextProps.clip.size &&
      prevProps.clip.modifiedAt === nextProps.clip.modifiedAt &&
      prevProps.viewMode === nextProps.viewMode &&
      prevProps.thumbnailUrl === nextProps.thumbnailUrl &&
      prevProps.isThumbnailCurrent === nextProps.isThumbnailCurrent &&
      prevProps.clip.metadata?.trim?.start === nextProps.clip.metadata?.trim?.start &&
      prevProps.clip.metadata?.trim?.end === nextProps.clip.metadata?.trim?.end &&
      prevProps.previewSrc === nextProps.previewSrc &&
      prevProps.isPreviewActive === nextProps.isPreviewActive &&
      Boolean(prevProps.onPreviewStart) === Boolean(nextProps.onPreviewStart) &&
      Boolean(prevProps.onPreviewStop) === Boolean(nextProps.onPreviewStop) &&
      prevProps.isSelected === nextProps.isSelected &&
      prevProps.showSelection === nextProps.showSelection &&
      prevProps.metadata?.duration === nextProps.metadata?.duration &&
      prevProps.metadata?.width === nextProps.metadata?.width &&
      prevProps.metadata?.height === nextProps.metadata?.height &&
      prevProps.metadata?.fps === nextProps.metadata?.fps &&
      prevProps.clip.metadata?.favorite === nextProps.clip.metadata?.favorite &&
      JSON.stringify(prevProps.clip.metadata?.tags) ===
        JSON.stringify(nextProps.clip.metadata?.tags) &&
      prevProps.clip.metadata?.game === nextProps.clip.metadata?.game
    )
  }
)

ClipCard.displayName = 'ClipCard'
