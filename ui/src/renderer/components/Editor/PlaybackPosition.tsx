import { useLayoutEffect, useRef, useState } from 'react'
import type { FC, MouseEvent } from 'react'

type Listener = (seconds: number, playing: boolean) => void

export interface PlaybackPosition {
  get: () => number
  /** The playhead was put somewhere: seek, pause, loop. */
  set: (seconds: number) => void
  /** The playhead moved along with the video. */
  advance: (seconds: number) => void
  subscribe: (listener: Listener) => () => void
}

// Every repaint of the clock costs more than showing a video frame, and nobody can read its last
// digit while it runs. This still updates it 20 times a second.
const CLOCK_INTERVAL_MS = 50

/**
 * The playhead moves on every frame while a clip plays. It lives outside React state so that only
 * the clock and the playhead update, not the whole editor.
 */
export const usePlaybackPosition = (): PlaybackPosition => {
  const [position] = useState<PlaybackPosition>(() => {
    let current = 0
    const listeners = new Set<Listener>()
    const move = (seconds: number, playing: boolean) => {
      current = seconds
      listeners.forEach(listener => listener(seconds, playing))
    }
    return {
      get: () => current,
      set: seconds => move(seconds, false),
      advance: seconds => move(seconds, true),
      subscribe: listener => {
        listeners.add(listener)
        listener(current, false)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  })
  return position
}

export const formatTime = (seconds: number): string => {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  const ms = Math.floor((seconds % 1) * 100)
  return `${mins}:${secs.toString().padStart(2, '0')}.${ms.toString().padStart(2, '0')}`
}

export const PlaybackClock: FC<{ position: PlaybackPosition }> = ({ position }) => {
  const ref = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    let shown = ''
    let shownAt = 0
    return position.subscribe((seconds, playing) => {
      const now = performance.now()
      if (playing && now - shownAt < CLOCK_INTERVAL_MS) return
      const text = formatTime(seconds)
      if (!ref.current || text === shown) return
      shown = text
      shownAt = now
      ref.current.textContent = text
    })
  }, [position])

  return <span ref={ref} className="font-mono text-text-primary" />
}

interface PlayheadProps {
  position: PlaybackPosition
  duration: number
  onDragStart: () => void
}

export const Playhead: FC<PlayheadProps> = ({ position, duration, onDragStart }) => {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const playhead = ref.current
    const timeline = playhead?.parentElement
    if (!playhead || !timeline) return

    let width = timeline.clientWidth
    let shownPixel = -1
    const show = (seconds: number) => {
      const fraction = Math.min(Math.max(Number.isFinite(seconds) ? seconds / duration : 0, 0), 1)
      // Most frames move the playhead by less than a pixel. Those need no layout or paint.
      const pixel = Math.round(fraction * width * window.devicePixelRatio)
      if (pixel === shownPixel) return
      shownPixel = pixel
      playhead.style.left = `${fraction * 100}%`
    }

    const observer = new ResizeObserver(() => {
      width = timeline.clientWidth
      shownPixel = -1
      show(position.get())
    })
    observer.observe(timeline)
    const unsubscribe = position.subscribe(show)
    return () => {
      observer.disconnect()
      unsubscribe()
    }
  }, [position, duration])

  return (
    <div
      ref={ref}
      className="absolute inset-y-0 w-0.5 cursor-ew-resize bg-white"
      onMouseDown={(event: MouseEvent) => {
        event.stopPropagation()
        onDragStart()
      }}
    >
      <div className="absolute -left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 rounded-full bg-white shadow-md" />
    </div>
  )
}
