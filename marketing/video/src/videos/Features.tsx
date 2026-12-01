import React from 'react'
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion'
import { AppScene } from '../components/AppScene'
import { Backdrop, Caption, KeyCap, SaveToast } from '../components/Parts'
import { FloatingShot } from '../components/Floating'
import { LAYOUTS, Layout, center, pad, rect, thumbOf, union } from '../data'
import { AudioBed, AudioCue, VARIANT_META, VariantId } from '../audio/AudioTrack'
import { SquadChatStack, StatusBadge, SubtitlePill, TactileBg } from '../motion/tactile'
import { M } from '../motion/kit'

const FIT = 0.8
const OFFY = 52
const CAP_X = 269
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

const TRIM_SFX: AudioCue[] = [
  { from: 76, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 100, src: 'sfx/ui-click.wav', vol: 0.75 },
  { from: 266, src: 'sfx/mute-off.wav', vol: 0.95 },
  { from: 340, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 368, src: 'sfx/ui-click.wav', vol: 0.75 },
  { from: 396, src: 'sfx/ui-click.wav', vol: 0.8 },
  { from: 432, src: 'sfx/export-done.wav', vol: 0.9 },
]

const TRIM_VO_V2: AudioCue[] = [
  { from: 12, src: 'vo/trim-v2-01.mp3', dur: 98 },   // 0.4s -> 3.6s
  { from: 136, src: 'vo/trim-v2-02.mp3', dur: 65 },  // 4.5s -> 6.7s
  { from: 256, src: 'vo/trim-v2-03.mp3', dur: 65 },  // 8.5s -> 10.7s
  { from: 344, src: 'vo/trim-v2-04.mp3', dur: 105 }, // 11.5s -> 15.0s
]

const TRIM_VO_V5: AudioCue[] = [
  { from: 16, src: 'vo/trim-v5-01.mp3', dur: 20 },
  { from: 142, src: 'vo/trim-v5-02.mp3', dur: 28 },
  { from: 262, src: 'vo/trim-v5-03.mp3', dur: 26 },
  { from: 356, src: 'vo/trim-v5-04.mp3', dur: 86 },
]

const TRIM_SUBS_V2 = [
  { from: 12, to: 118, text: '“Tag it as an ace. Star it as a favorite.”' },
  { from: 136, to: 224, text: '“Drag the handles to keep just the 5K.”', accent: M.teal },
  { from: 256, to: 332, text: '“Flip your mic track off — keep the headshots.”', accent: M.violet },
  { from: 344, to: 472, text: '“Pick 10 MB, hit export, drag it straight into Discord.”', accent: M.teal },
]

const TRIM_SUBS_V3 = [
  { from: 14, to: 220, text: '♪  Trim out the fluff, keep the play you want  ♪', accent: M.teal },
  { from: 245, to: 380, text: '♪  Mute your screaming mic, keep the game sound crisp  ♪', accent: M.violet },
  { from: 385, to: 500, text: '♪  Under ten megs flat, drop it right in the chat  ♪', accent: M.teal },
]

// Feature clip: open the Sheriff Ace clip, tag, trim, mute the mic, export for Discord.
export const TRIM_FRAMES = 510
export const TrimExport: React.FC<{ layout: Layout; variant?: VariantId; posterFrame?: number }> = ({ layout, variant = 'v1-beat' }) => {
  const frame = useCurrentFrame()
  const meta = VARIANT_META[variant]
  const L = LAYOUTS[layout]
  const R = (shot: string, key: string) => rect(layout, shot, key)
  const P = (shot: string, key: string) => center(R(shot, key))
  const full = { x: L.width / 2, y: L.height / 2, z: 1 }
  const focus = (r: { x: number; y: number; w: number; h: number }, z: number) => ({ ...center(r), z })
  const video = R('10-editor-trimmed', 'video')
  const timeline = R('10-editor-trimmed', 'timeline')
  const trimArea = pad(union(timeline, { ...video, y: video.y + video.h * 0.55, h: video.h * 0.45 }), 20)
  const audio = union(R('11-editor-audio', 'desktopAudio'), R('11-editor-audio', 'micVolume'), R('11-editor-audio', 'desktopVolume'))
  const exportArea = union(R('12-editor-size-menu', 'option10'), R('11-editor-audio', 'exportButton'), R('11-editor-audio', 'trimOriginal'))
  const header = union(R('09-editor', 'tagInput'), R('09-editor', 'favorite'))
  const size = R('14-export-complete', 'size') as unknown as { width: number; height: number }
  const fadeIn = interpolate(frame, [0, 14], [0, 1], clamp)

  const musicFile = variant === 'v3-vocal' ? 'flow-v3-vocal.mp3' : meta.music
  const musicStart = variant === 'v3-vocal' ? 56 : meta.musicStartSec
  const voCues = variant === 'v2-narrated' ? TRIM_VO_V2 : variant === 'v5-hype' ? TRIM_VO_V5 : []
  const sfxCues =
    variant === 'v4-tactile'
      ? [...TRIM_SFX, { from: 280, src: 'sfx/chat-pop.wav', vol: 0.72 }, { from: 455, src: 'sfx/chat-pop.wav', vol: 0.72 }]
      : TRIM_SFX

  return (
    <AbsoluteFill>
      <AudioBed
        music={musicFile}
        startSec={musicStart}
        baseVol={meta.musicVol}
        duckVol={meta.duckVol}
        voCues={voCues}
        sfxCues={sfxCues}
        fadeInFrames={10}
        fadeOutFrames={18}
        sfxGain={meta.sfxVol}
      />
      {variant === 'v4-tactile' || variant === 'v5-hype' ? <TactileBg tint={variant === 'v5-hype' ? 'pure' : 'slate'} /> : <Backdrop />}
      <AppScene
        layout={layout}
        fit={FIT}
        offsetY={OFFY}
        opacity={fadeIn}
        shots={[
          { name: '09-editor', at: 0 },
          { name: '09b-editor-tagged', at: 86, fade: 10 },
          { name: '10-editor-trimmed', at: 148, fade: 20 },
          { name: '11-editor-audio', at: 272, fade: 6 },
          { name: '12-editor-size-menu', at: 344, fade: 5 },
          { name: '11-editor-audio', at: 372, fade: 5 },
          { name: '13-editor-exporting', at: 400, fade: 5 },
          { name: '13b-editor-exported', at: 432, fade: 8 },
        ]}
        cam={[
          { at: 0, ...full },
          { at: 44, ...full },
          { at: 70, ...focus(pad(header, 160), 1.45), dur: 26 },
          { at: 110, ...focus(pad(header, 160), 1.45) },
          { at: 138, ...focus(trimArea, 1.28), dur: 26 },
          { at: 240, ...focus(trimArea, 1.28) },
          { at: 264, ...focus(pad(audio, 60), 1.3), dur: 22 },
          { at: 322, ...focus(pad(audio, 60), 1.3) },
          { at: 342, ...focus(pad(exportArea, 80), 1.3), dur: 20 },
          { at: 440, ...focus(pad(exportArea, 80), 1.3) },
          { at: 462, ...full, dur: 22 },
        ]}
        ptr={[
          { at: 40, x: L.width * 0.62, y: L.height * 0.55 },
          { at: 76, ...P('09-editor', 'tagInput'), dur: 30, click: true },
          { at: 100, ...P('09-editor', 'favorite'), dur: 16, click: true },
          { at: 138, x: R('09-editor', 'startMarker').x + 2, y: R('09-editor', 'startMarker').y + 4, dur: 28 },
          { at: 170, x: R('10-editor-trimmed', 'startMarker').x + 2, y: R('10-editor-trimmed', 'startMarker').y + 4, dur: 26 },
          { at: 266, ...P('11-editor-audio', 'mic'), dur: 28, click: true },
          { at: 340, ...P('11-editor-audio', 'sizeMenu'), dur: 26, click: true },
          { at: 368, ...P('12-editor-size-menu', 'option10'), dur: 20, click: true },
          { at: 396, ...P('11-editor-audio', 'exportButton'), dur: 22, click: true },
          { at: 430, x: P('11-editor-audio', 'exportButton').x + 120, y: P('11-editor-audio', 'exportButton').y + 90, dur: 16, hide: true },
        ]}
        spots={[{ from: 278, to: 330, rect: pad(audio, 14), radius: 12 }]}
        videos={[{ from: 174, to: 254, rect: video, src: 'ace-kills1to4.mp4', trimBefore: 18 }]}
      />
      <FloatingShot layout={layout} name="14-export-complete" from={452} to={510} width={size.width} height={size.height} scale={0.95} y={560} />

      <Caption from={4} to={132} title="Tag the ace." sub="Add tags and favorites straight from the editor." x={CAP_X} pos="bottom" />
      <Caption from={136} to={258} title="Trim to the 5K." sub="Drag the handles. Playback stays inside the trim." x={CAP_X} />
      <Caption from={262} to={334} title="Mute the mic, keep the game." sub="Game and mic audio are separate tracks." x={CAP_X} pos="bottom" />
      <Caption from={338} to={510} title="Export under 10 MB for Discord." sub="Or 50 MB, 100 MB, or the original file." x={CAP_X} />

      {variant === 'v4-tactile' && (
        <div style={{ position: 'absolute', left: 52, bottom: 52 }}>
          <SquadChatStack
            w={410}
            messages={[
              { user: 'theo', color: '#c084fc', text: 'mute your mic before sending pls', time: '10:39 PM', at: 276 },
              { user: 'mira', color: M.teal, text: 'already done · 9.4 MB', time: '10:39 PM', badge: '≤10 MB', at: 454 },
            ]}
          />
        </div>
      )}

      {variant === 'v5-hype' && (
        <div style={{ position: 'absolute', right: 48, top: 38 }}>
          <StatusBadge text="AV1 / H.264 · SEPARATE TRACKS" at={8} dot={M.teal} />
        </div>
      )}

      {variant === 'v2-narrated' && <SubtitlePill cues={TRIM_SUBS_V2} bottom={28} />}
      {variant === 'v3-vocal' && <SubtitlePill cues={TRIM_SUBS_V3} bottom={28} />}
    </AbsoluteFill>
  )
}

// Feature clip: a clip arrives, preview it, filter, favorite, select in bulk.
export const LIBRARY_FRAMES = 510
export const LibraryFeature: React.FC<{ layout: Layout; posterFrame?: number }> = ({ layout }) => {
  const frame = useCurrentFrame()
  const L = LAYOUTS[layout]
  const R = (shot: string, key: string) => rect(layout, shot, key)
  const P = (shot: string, key: string) => center(R(shot, key))
  const full = { x: L.width / 2, y: L.height / 2, z: 1 }
  const newCard = R('03-library-new-clip', 'newCard')
  const bulkBar = R('08-library-selected', 'bulkBar')
  const fadeIn = interpolate(frame, [0, 14], [0, 1], clamp)
  const filters = union(R('01-library', 'favorites'), R('01-library', 'gameFilter'), R('01-library', 'tagFilter'))

  return (
    <AbsoluteFill>
      <Backdrop />
      <AppScene
        layout={layout}
        fit={FIT}
        offsetY={OFFY}
        opacity={fadeIn}
        shots={[
          { name: '01-library', at: 0 },
          { name: '03-library-new-clip', at: 96, fade: 14 },
          { name: '02-library-hover', at: 196, fade: 8 },
          { name: '05-library-favorites', at: 262, fade: 8 },
          { name: '04-library-filter-game', at: 326, fade: 8 },
          { name: '03-library-new-clip', at: 380, fade: 10 },
          { name: '08-library-selected', at: 420, fade: 8 },
        ]}
        cam={[
          { at: 0, ...full },
          { at: 250, ...full },
          { at: 272, ...center(pad(filters, 200)), z: 1.45, dur: 22 },
          { at: 360, ...center(pad(filters, 200)), z: 1.45 },
          { at: 384, ...full, dur: 24 },
        ]}
        ptr={[
          { at: 150, x: newCard.x + newCard.w * 1.3, y: newCard.y + newCard.h * 1.25 },
          { at: 194, ...P('02-library-hover', 'card'), dur: 34 },
          { at: 258, ...P('01-library', 'favorites'), dur: 26, click: true },
          { at: 322, ...P('01-library', 'gameFilter'), dur: 24, click: true },
          { at: 372, ...P('01-library', 'gameFilter'), dur: 1, click: true },
          { at: 400, x: R('08-library-selected', 'c0').x + R('08-library-selected', 'c0').w - 22, y: R('08-library-selected', 'c0').y + 22, dur: 26, click: true },
          { at: 410, x: R('08-library-selected', 'c2').x + R('08-library-selected', 'c2').w - 22, y: R('08-library-selected', 'c2').y + 22, dur: 10, click: true },
          { at: 420, x: R('08-library-selected', 'c5').x + R('08-library-selected', 'c5').w - 22, y: R('08-library-selected', 'c5').y + 22, dur: 10, click: true },
          { at: 470, ...center(bulkBar), dur: 30 },
        ]}
        spots={[
          { from: 112, to: 186, rect: newCard, radius: 12 },
          { from: 204, to: 252, rect: R('02-library-hover', 'card'), radius: 12, dim: 0.45 },
          { from: 436, to: 510, rect: pad(bulkBar, 6), radius: 10, dim: 0.5 },
        ]}
        labels={[{ from: 120, to: 184, rect: newCard, text: 'Just saved', side: 'top' }]}
      />
      <KeyCap appear={40} press={54} y={880} />
      <SaveToast from={60} to={150} />

      <Caption from={4} to={188} title="One key, and it's in your library." sub="Every clip shows up as soon as it's saved." x={CAP_X} />
      <Caption from={192} to={256} title="Hover to preview." sub="No need to open a clip to find it." x={CAP_X} />
      <Caption from={260} to={392} title="Favorites, tags and games." sub="Filter the library in one click." x={CAP_X} pos="bottom" />
      <Caption from={396} to={510} title="Select several, act once." sub="Tag, favorite, export or delete in bulk." x={CAP_X} />
    </AbsoluteFill>
  )
}
