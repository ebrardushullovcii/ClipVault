import React from 'react'
import { Audio, Sequence, interpolate, staticFile, useVideoConfig } from 'remotion'

export type VariantId = 'v1-beat' | 'v2-narrated' | 'v3-vocal' | 'v4-tactile' | 'v5-hype'

export type AudioCue = {
  from: number
  src: string // relative to public/audio/
  vol?: number
  dur?: number // optional duration in frames (for ducking calculation)
}

export const VARIANT_META: Record<
  VariantId,
  {
    label: string
    short: string
    talking: boolean
    music: string
    musicStartSec: number
    musicVol: number
    duckVol: number
    gameAudioVol: number
    sfxVol: number
  }
> = {
  'v1-beat': {
    label: 'v1 · Studio Beat + Real Ace SFX (No Talking)',
    short: 'Beat + Game SFX',
    talking: false,
    music: 'flow-v1-punchy.mp3',
    musicStartSec: 4,
    musicVol: 0.42,
    duckVol: 0.42,
    gameAudioVol: 0.95,
    sfxVol: 0.72,
  },
  'v2-narrated': {
    label: 'v2 · Witty Spoken Explainer + Chill Bed (Talking)',
    short: 'Spoken Explainer',
    talking: true,
    music: 'flow-v2-chill.mp3',
    musicStartSec: 2,
    musicVol: 0.34,
    duckVol: 0.14,
    gameAudioVol: 0.55,
    sfxVol: 0.52,
  },
  'v3-vocal': {
    label: 'v3 · Flow Music Vocal Anthem (Catchy Song About ClipVault)',
    short: 'Flow Vocal Anthem',
    talking: true,
    music: 'flow-v3-vocal-launch.mp3',
    musicStartSec: 0,
    musicVol: 0.76,
    duckVol: 0.76,
    gameAudioVol: 0.48,
    sfxVol: 0.58,
  },
  'v4-tactile': {
    label: 'v4 · Kit-Style Tactile UI + Discord Banter (No Voiceover)',
    short: 'Tactile + Discord',
    talking: false,
    music: 'flow-v4-playful.mp3',
    musicStartSec: 0,
    musicVol: 0.44,
    duckVol: 0.44,
    gameAudioVol: 0.85,
    sfxVol: 0.76,
  },
  'v5-hype': {
    label: 'v5 · Hype Ace Montage + Punchy Voice Drops (Hybrid)',
    short: 'Hype Montage + Drops',
    talking: true,
    music: 'flow-v5-hype.mp3',
    musicStartSec: 2,
    musicVol: 0.44,
    duckVol: 0.2,
    gameAudioVol: 0.95,
    sfxVol: 0.8,
  },
}

export const AudioBed: React.FC<{
  music: string
  startSec?: number
  baseVol: number
  duckVol?: number
  voCues?: AudioCue[]
  sfxCues?: AudioCue[]
  fadeInFrames?: number
  fadeOutFrames?: number
  sfxGain?: number
}> = ({
  music,
  startSec = 0,
  baseVol,
  duckVol = baseVol,
  voCues = [],
  sfxCues = [],
  fadeInFrames = 14,
  fadeOutFrames = 26,
  sfxGain = 0.7,
}) => {
  const { fps, durationInFrames } = useVideoConfig()

  // Compute dynamic volume with smooth fade-in, fade-out, and ducking around voiceover cues.
  const musicVolume = (f: number) => {
    const fadeIn = fadeInFrames > 0 ? interpolate(f, [0, fadeInFrames], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 1
    const fadeOut =
      fadeOutFrames > 0
        ? interpolate(f, [durationInFrames - fadeOutFrames, durationInFrames], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
        : 1

    let duck = 0
    const ramp = Math.round(fps * 0.22)
    for (const cue of voCues) {
      const len = cue.dur ?? Math.round(fps * 2.8)
      const a = cue.from - ramp
      const b = cue.from
      const c = cue.from + len
      const d = cue.from + len + ramp
      if (f >= a && f <= d) {
        const k =
          f < b ? (f - a) / ramp : f > c ? 1 - (f - c) / ramp : 1
        if (k > duck) duck = k
      }
    }
    const level = baseVol + (duckVol - baseVol) * duck
    return Math.max(0, level * fadeIn * fadeOut)
  }

  return (
    <>
      <Audio src={staticFile(`audio/${music}`)} startFrom={Math.round(startSec * fps)} volume={musicVolume} />
      {voCues.map((c, i) => (
        <Sequence key={`vo-${i}`} from={c.from}>
          <Audio src={staticFile(`audio/${c.src}`)} volume={c.vol ?? 1.0} />
        </Sequence>
      ))}
      {sfxCues.map((c, i) => (
        <Sequence key={`sfx-${i}`} from={c.from}>
          <Audio src={staticFile(`audio/${c.src}`)} volume={(c.vol ?? 1.0) * sfxGain} />
        </Sequence>
      ))}
    </>
  )
}
