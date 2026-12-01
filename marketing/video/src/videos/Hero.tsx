import React from 'react'
import { AbsoluteFill, Sequence, interpolate, useCurrentFrame } from 'remotion'
import { AppScene, stageRect } from '../components/AppScene'
import { Backdrop, Gameplay, KeyCap, SaveToast } from '../components/Parts'
import { LAYOUTS, Layout, center, pad, rect, thumbOf, union } from '../data'
import { AudioBed, AudioCue, VARIANT_META, VariantId } from '../audio/AudioTrack'
import { SpacedBanner, SquadChatStack, StatusBadge, SubtitlePill, TactileBg } from '../motion/tactile'
import { M } from '../motion/kit'

// 12 s (360 frames @ 30fps) punchy loop: 5K Sheriff Ace -> hotkey -> library -> trim -> export.
export const HERO_FRAMES = 360
const FIT = 0.88

const HERO_SFX: AudioCue[] = [
  { from: 96, src: 'sfx/key-thock.wav', vol: 1.0 },
  { from: 104, src: 'sfx/toast-chime.wav', vol: 0.8 },
  { from: 182, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 286, src: 'sfx/ui-click.wav', vol: 0.8 },
  { from: 318, src: 'sfx/export-done.wav', vol: 0.85 },
]

const HERO_VO_V2: AudioCue[] = [
  { from: 12, src: 'vo/hero-v2-01.mp3', dur: 82 },    // 0.4s -> 3.1s
  { from: 122, src: 'vo/hero-v2-02.mp3', dur: 48 },   // 4.1s -> 5.6s
  { from: 218, src: 'vo/hero-v2-03.mp3', dur: 118 },  // 7.3s -> 11.2s
]

const HERO_VO_V5: AudioCue[] = [
  { from: 10, src: 'vo/hero-v5-01.mp3', dur: 26 },
  { from: 96, src: 'vo/hero-v5-02.mp3', dur: 28 },
  { from: 292, src: 'vo/hero-v5-03.mp3', dur: 26 },
]

const HERO_SUBS_V2 = [
  { from: 12, to: 96, text: '“Hit an ace. Tap your hotkey.”' },
  { from: 122, to: 184, text: '“Saved straight to your library.”', accent: M.teal },
  { from: 218, to: 344, text: '“Trim, mute your mic, export under 10 MB. Done.”', accent: M.teal },
]

const HERO_SUBS_V3 = [
  { from: 16, to: 150, text: '♪  Clutch now, clip later — straight in the vault  ♪', accent: M.teal },
  { from: 180, to: 344, text: '♪  Trim out the fluff, keep the play you want  ♪', accent: M.teal },
]

export const Hero: React.FC<{ layout: Layout; variant?: VariantId; posterFrame?: number }> = ({ layout, variant = 'v1-beat' }) => {
  const frame = useCurrentFrame()
  const meta = VARIANT_META[variant]
  const r = (shot: string, key: string) => rect(layout, shot, key)
  const newCard = r('03-library-new-clip', 'newCard')
  const cardTarget = stageRect(layout, thumbOf(newCard), undefined, FIT)
  const c = (shot: string, key: string) => center(r(shot, key))
  const start09 = r('09-editor', 'startMarker')
  const start10 = r('10-editor-trimmed', 'startMarker')
  const L = LAYOUTS[layout]
  const full = { x: L.width / 2, y: L.height / 2, z: 1 }
  const focus = (q: { x: number; y: number; w: number; h: number }, z: number) => ({ ...center(q), z })
  const video = r('10-editor-trimmed', 'video')
  const trimArea = pad(union(r('10-editor-trimmed', 'timeline'), { ...video, y: video.y + video.h * 0.55, h: video.h * 0.45 }), 20)
  const exportArea = union(r('11-editor-audio', 'exportButton'), r('11-editor-audio', 'trimOriginal'), r('11-editor-audio', 'sizeMenu'))

  const appOpacity = interpolate(frame, [106, 124, 330, 352], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })

  const musicFile = variant === 'v3-vocal' ? 'flow-v3-vocal-chorus.mp3' : meta.music
  const musicStart = variant === 'v3-vocal' ? 0 : meta.musicStartSec
  const voCues = variant === 'v2-narrated' ? HERO_VO_V2 : variant === 'v5-hype' ? HERO_VO_V5 : []
  const sfxCues =
    variant === 'v4-tactile'
      ? [...HERO_SFX, { from: 130, src: 'sfx/chat-pop.wav', vol: 0.7 }, { from: 320, src: 'sfx/chat-pop.wav', vol: 0.7 }]
      : HERO_SFX

  const gameVol = (f: number) => {
    const out = interpolate(f, [105, 140], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
    return meta.gameAudioVol * out
  }

  return (
    <AbsoluteFill>
      <AudioBed
        music={musicFile}
        startSec={musicStart}
        baseVol={meta.musicVol}
        duckVol={meta.duckVol}
        voCues={voCues}
        sfxCues={sfxCues}
        fadeInFrames={8}
        fadeOutFrames={14}
        sfxGain={meta.sfxVol}
      />
      {variant === 'v4-tactile' || variant === 'v5-hype' ? <TactileBg tint={variant === 'v5-hype' ? 'pure' : 'slate'} /> : <Backdrop />}
      <AppScene
        layout={layout}
        fit={FIT}
        opacity={appOpacity}
        shots={[
          { name: '03-library-new-clip', at: 0 },
          { name: '09-editor', at: 196, fade: 10 },
          { name: '10-editor-trimmed', at: 230, fade: 18 },
          { name: '13-editor-exporting', at: 292, fade: 5 },
          { name: '13b-editor-exported', at: 318, fade: 8 },
        ]}
        spots={[{ from: 138, to: 196, rect: newCard, radius: 12 }]}
        labels={[{ from: 146, to: 192, rect: newCard, text: 'Just saved · 5K Ace', side: 'top' }]}
        cam={[
          { at: 0, ...full },
          { at: 204, ...full },
          { at: 228, ...focus(trimArea, 1.3), dur: 24 },
          { at: 262, ...focus(trimArea, 1.3) },
          { at: 284, ...focus(pad(exportArea, 90), 1.45), dur: 22 },
          { at: 318, ...focus(pad(exportArea, 90), 1.45) },
          { at: 340, ...full, dur: 22 },
        ]}
        ptr={[
          { at: 160, x: newCard.x + newCard.w * 1.4, y: newCard.y + newCard.h * 1.3 },
          { at: 182, ...center(thumbOf(newCard)), dur: 22, click: true },
          { at: 222, x: start09.x + 2, y: start09.y + 4, dur: 24 },
          { at: 246, x: start10.x + 2, y: start10.y + 4, dur: 20, click: false },
          { at: 286, ...c('10-editor-trimmed', 'exportButton'), dur: 26, click: true },
          { at: 312, x: c('10-editor-trimmed', 'exportButton').x + 140, y: c('10-editor-trimmed', 'exportButton').y + 80, dur: 18, hide: true },
        ]}
      />

      {/* Sheriff Ace supercut: 4th + 5th Ace kill (starting at 2.8s of 7.45s supercut -> 4.65s of pure Ace finish!) */}
      <Sequence from={0} durationInFrames={150}>
        <Gameplay
          src="ace-supercut.mp4"
          trimBefore={Math.round(2.7 * 30)}
          muted={false}
          volume={gameVol}
          zoom={[1.05, 1.0]}
          shrink={{ from: 110, to: 140, rect: cardTarget }}
          fadeOut={[134, 148]}
        />
      </Sequence>

      {frame < 120 && (
        <div style={{ position: 'absolute', left: 44, top: 38 }}>
          <StatusBadge text="VALORANT · 5K SHERIFF ACE" at={4} dot={M.teal} />
        </div>
      )}

      <KeyCap appear={84} press={96} />
      <SaveToast from={100} to={176} />

      {variant === 'v4-tactile' && (
        <div style={{ position: 'absolute', left: 48, bottom: 48 }}>
          <SquadChatStack
            w={410}
            messages={[
              { user: 'spoxx', color: '#facc15', text: '??????????????????', time: '10:38 PM', at: 126 },
              { user: 'mira', color: M.teal, text: 'trimmed & exported · 9.4 MB ✓', time: '10:39 PM', badge: 'MP4', at: 316 },
            ]}
          />
        </div>
      )}

      {variant === 'v5-hype' && frame < 44 && (
        <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
          <SpacedBanner text="CLUTCH NOW" sub="5K SHERIFF ACE" at={2} out={32} size={74} />
        </AbsoluteFill>
      )}

      {variant === 'v2-narrated' && <SubtitlePill cues={HERO_SUBS_V2} bottom={34} />}
      {variant === 'v3-vocal' && <SubtitlePill cues={HERO_SUBS_V3} bottom={34} />}

      {/* Loop seam */}
      <Sequence from={334} durationInFrames={26}>
        <Gameplay src="ace-supercut.mp4" trimBefore={Math.round(2.0 * 30)} zoom={[1.05, 1.05]} fadeIn={24} muted />
      </Sequence>
    </AbsoluteFill>
  )
}
