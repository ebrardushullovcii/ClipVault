import { useCallback, useEffect, useRef } from 'react'
import type { RefObject } from 'react'

export interface StreamingAudioTrack {
  id: number | string
  url: string | null
  gain: number
}

interface ManagedTrack {
  id: string
  url: string
  audio: HTMLAudioElement
  error: () => void
  gain: number
  // Set once a track is boosted past 100%: media elements cap volume at 1.
  boost?: { source: MediaElementAudioSourceNode; node: GainNode }
}

type Playback = {
  play: (time: number) => void
  stop: () => void
  sync: () => void
  release: () => void
  updateTracks: (nextTracks: StreamingAudioTrack[]) => void
}

const MAX_TRACK_GAIN = 5

const clampVolume = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(MAX_TRACK_GAIN, value)) : 0

const MAX_AUDIO_DRIFT = 0.06

// Let Chromium buffer compressed audio instead of decoding entire clips into RAM.
// The silent video is the clock; each active track retains its own independent gain,
// while muted/disabled tracks stay paused so we never spin up unused decoders.
export function useStreamingAudio(
  videoRef: RefObject<HTMLVideoElement>,
  tracksInput: StreamingAudioTrack[],
  onError: () => void
) {
  const playback = useRef<Playback | null>(null)
  const latest = useRef({ tracksInput, onError })
  latest.current = { tracksInput, onError }

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    let disposed = false
    let playing = false
    let lastSync = 0
    let generation = 0
    const managed = new Map<string, ManagedTrack>()
    let mixer: { context: AudioContext; limiter: DynamicsCompressorNode } | null = null

    const canPlay = () =>
      !disposed && !video.paused && !video.seeking && document.visibilityState !== 'hidden'

    // Tracks above 100% play through Web Audio gain, then a fast limiter so the
    // preview matches the export's alimiter instead of clipping harshly.
    const getMixer = () => {
      if (mixer || disposed) return mixer
      const Context = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext
      if (!Context) return null
      try {
        const context = new Context()
        const limiter = context.createDynamicsCompressor()
        limiter.threshold.value = -1
        limiter.knee.value = 0
        limiter.ratio.value = 20
        limiter.attack.value = 0.003
        limiter.release.value = 0.05
        limiter.connect(context.destination)
        mixer = { context, limiter }
      } catch {
        mixer = null
      }
      return mixer
    }

    const resumeMixer = () => {
      if (mixer?.context.state === 'suspended') void mixer.context.resume().catch(() => {})
    }

    const applyGain = (entry: ManagedTrack) => {
      if (!entry.boost && entry.gain > 1) {
        const current = getMixer()
        if (current) {
          try {
            const source = current.context.createMediaElementSource(entry.audio)
            const node = current.context.createGain()
            source.connect(node)
            node.connect(current.limiter)
            entry.boost = { source, node }
          } catch {
            entry.boost = undefined
          }
        }
      }
      if (entry.boost) {
        entry.audio.volume = 1
        entry.boost.node.gain.value = entry.gain
        resumeMixer()
      } else {
        entry.audio.volume = Math.min(1, entry.gain)
      }
    }

    const startSingleTrack = (entry: ManagedTrack, currentGeneration: number) => {
      if (entry.gain <= 0) {
        entry.audio.pause()
        return
      }
      const time = video.currentTime
      if (Number.isFinite(entry.audio.duration) && time >= entry.audio.duration) {
        entry.audio.pause()
        return
      }
      if (Math.abs(entry.audio.currentTime - time) > MAX_AUDIO_DRIFT) {
        entry.audio.currentTime = time
      }
      entry.audio.playbackRate = video.playbackRate
      if (entry.boost) resumeMixer()
      void entry.audio
        .play()
        .then(() => {
          if (!playing || disposed || entry.gain <= 0) {
            entry.audio.pause()
          } else if (currentGeneration === generation && canPlay()) {
            if (Math.abs(entry.audio.currentTime - video.currentTime) > MAX_AUDIO_DRIFT) {
              entry.audio.currentTime = video.currentTime
            }
          }
        })
        .catch((error: unknown) => {
          if (
            !disposed &&
            currentGeneration === generation &&
            !(error instanceof DOMException && error.name === 'AbortError')
          ) {
            latest.current.onError()
          }
        })
    }

    const disposeEntry = (entry: ManagedTrack) => {
      entry.audio.pause()
      entry.audio.removeEventListener('error', entry.error)
      entry.audio.removeAttribute('src')
      entry.audio.load()
      if (entry.boost) {
        entry.boost.source.disconnect()
        entry.boost.node.disconnect()
        entry.boost = undefined
      }
    }

    const stop = () => {
      playing = false
      generation += 1
      managed.forEach(entry => entry.audio.pause())
    }

    const play = (_time: number) => {
      if (!canPlay() || playing) return
      playing = true
      const currentGeneration = ++generation
      managed.forEach(entry => {
        startSingleTrack(entry, currentGeneration)
      })
    }

    const sync = () => {
      if (!playing || disposed) return
      if (!canPlay()) {
        stop()
        return
      }
      const now = performance.now()
      if (now - lastSync < 250) return
      lastSync = now
      managed.forEach(entry => {
        if (entry.gain <= 0) {
          if (!entry.audio.paused) entry.audio.pause()
          return
        }
        if (entry.audio.paused || entry.audio.seeking || entry.audio.readyState < 2) return
        const drift = entry.audio.currentTime - video.currentTime
        if (Math.abs(drift) > MAX_AUDIO_DRIFT) {
          entry.audio.currentTime = video.currentTime
        }
        // Repeated fractional rate changes accumulate time-stretcher latency in
        // Chromium even when currentTime appears aligned. Keep a stable rate.
        if (entry.audio.playbackRate !== video.playbackRate) {
          entry.audio.playbackRate = video.playbackRate
        }
      })
    }

    const updateTracks = (nextTracks: StreamingAudioTrack[]) => {
      if (disposed) return
      const nextKeys = new Set<string>()

      for (const spec of nextTracks) {
        const key = String(spec.id)
        if (!spec.url) continue
        nextKeys.add(key)
        const clampedGain = clampVolume(spec.gain)
        const existing = managed.get(key)

        if (existing && existing.url === spec.url) {
          const wasMuted = existing.gain <= 0
          existing.gain = clampedGain
          applyGain(existing)
          if (clampedGain <= 0) {
            if (!existing.audio.paused) existing.audio.pause()
          } else if (wasMuted && playing && canPlay()) {
            startSingleTrack(existing, generation)
          }
          continue
        }

        if (existing) {
          disposeEntry(existing)
          managed.delete(key)
        }

        const audio = new Audio()
        audio.crossOrigin = 'anonymous'
        audio.preload = clampedGain > 0 ? 'auto' : 'metadata'
        const error = () => {
          if (!disposed) latest.current.onError()
        }
        audio.addEventListener('error', error)
        audio.src = spec.url
        audio.load()

        const entry: ManagedTrack = {
          id: key,
          url: spec.url,
          audio,
          error,
          gain: clampedGain,
        }
        managed.set(key, entry)
        applyGain(entry)

        if (clampedGain > 0 && playing && canPlay()) {
          startSingleTrack(entry, generation)
        }
      }

      // Remove tracks no longer present
      for (const [key, entry] of Array.from(managed.entries())) {
        if (!nextKeys.has(key)) {
          disposeEntry(entry)
          managed.delete(key)
        }
      }
    }

    const release = () => {
      if (disposed) return
      disposed = true
      stop()
      managed.forEach(disposeEntry)
      managed.clear()
      if (mixer) {
        mixer.limiter.disconnect()
        void mixer.context.close().catch(() => {})
        mixer = null
      }
    }

    const player: Playback = {
      play,
      stop,
      sync,
      release,
      updateTracks,
    }
    playback.current = player
    updateTracks(latest.current.tracksInput)
    if (canPlay()) play(video.currentTime)

    return () => {
      release()
      if (playback.current === player) playback.current = null
    }
  }, [videoRef])

  useEffect(() => {
    playback.current?.updateTracks(tracksInput)
  }, [tracksInput])

  return {
    startAudioPlayback: useCallback((time: number) => playback.current?.play(time), []),
    stopAudioPlayback: useCallback(() => playback.current?.stop(), []),
    syncAudioPlayback: useCallback(() => playback.current?.sync(), []),
    releaseAudioPlayback: useCallback(() => playback.current?.release(), []),
  }
}
