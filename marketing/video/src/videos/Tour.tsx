import React from 'react'
import { AbsoluteFill, Sequence, interpolate, useCurrentFrame } from 'remotion'
import { AppScene, stageRect } from '../components/AppScene'
import { Backdrop, Brand, Caption, Gameplay, KeyCap, SaveToast } from '../components/Parts'
import { FloatingShot } from '../components/Floating'
import { LAYOUTS, Layout, center, pad, rect, thumbOf, union } from '../data'
import { AudioBed, AudioCue, VARIANT_META, VariantId } from '../audio/AudioTrack'
import { SquadChatStack, StatusBadge, SubtitlePill, TactileBg } from '../motion/tactile'
import { M } from '../motion/kit'

// 50 s (1500 frames @ 30fps) full product tour with 5 distinct creative variants!
export const TOUR_FRAMES = 1500
const FIT = 0.8
const OFFY = 52
const CAP_X = 269

const TOUR_SFX: AudioCue[] = [
  { from: 158, src: 'sfx/key-thock.wav', vol: 1.0 },
  { from: 166, src: 'sfx/toast-chime.wav', vol: 0.85 },
  { from: 396, src: 'sfx/ui-click.wav', vol: 0.65 },
  { from: 452, src: 'sfx/ui-click.wav', vol: 0.65 },
  { from: 506, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 550, src: 'sfx/ui-click.wav', vol: 0.65 },
  { from: 712, src: 'sfx/mute-off.wav', vol: 0.95 },
  { from: 800, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 830, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 860, src: 'sfx/ui-click.wav', vol: 0.8 },
  { from: 896, src: 'sfx/export-done.wav', vol: 0.9 },
  { from: 1130, src: 'sfx/ui-click.wav', vol: 0.65 },
]

// Non-overlapping measured VO cues for v2-narrated (30fps)
const TOUR_VO_V2: AudioCue[] = [
  { from: 8, src: 'vo/tour-v2-01.mp3', dur: 102 },     // 0.3s -> 3.6s
  { from: 116, src: 'vo/tour-v2-02.mp3', dur: 156 },   // 3.9s -> 9.0s
  { from: 278, src: 'vo/tour-v2-03.mp3', dur: 120 },   // 9.3s -> 13.2s
  { from: 404, src: 'vo/tour-v2-04.mp3', dur: 124 },   // 13.5s -> 17.6s
  { from: 536, src: 'vo/tour-v2-05.mp3', dur: 104 },   // 17.9s -> 21.3s
  { from: 660, src: 'vo/tour-v2-06.mp3', dur: 138 },   // 22.0s -> 26.5s
  { from: 806, src: 'vo/tour-v2-07.mp3', dur: 126 },   // 26.9s -> 31.0s
  { from: 954, src: 'vo/tour-v2-08.mp3', dur: 100 },   // 31.8s -> 35.1s
  { from: 1076, src: 'vo/tour-v2-09.mp3', dur: 116 },  // 35.9s -> 39.7s
  { from: 1206, src: 'vo/tour-v2-10.mp3', dur: 288 },  // 40.2s -> 49.7s
]

// Punchy drops for v5-hype (30fps)
const TOUR_VO_V5: AudioCue[] = [
  { from: 10, src: 'vo/tour-v5-01.mp3', dur: 24 },
  { from: 94, src: 'vo/tour-v5-02.mp3', dur: 100 },
  { from: 214, src: 'vo/tour-v5-03.mp3', dur: 94 },
  { from: 520, src: 'vo/tour-v5-04.mp3', dur: 78 },
  { from: 706, src: 'vo/tour-v5-05.mp3', dur: 96 },
  { from: 816, src: 'vo/tour-v5-06.mp3', dur: 88 },
  { from: 1094, src: 'vo/tour-v5-07.mp3', dur: 132 },
  { from: 1365, src: 'vo/tour-v5-08.mp3', dur: 110 },
]

const TOUR_SUBS_V2 = [
  { from: 8, to: 110, text: '“ClipVault — a free, open-source game clipper for Windows.”' },
  { from: 116, to: 270, text: '“Hit your hotkey after something hype to save the last 2 minutes.”', accent: M.teal },
  { from: 278, to: 398, text: '“Lands straight at the top of your library, named by date and game.”' },
  { from: 404, to: 528, text: '“Hover to preview in the grid, or filter by favorites and game.”' },
  { from: 536, to: 650, text: '“Open it up, tag it as an ace, drag the handles to the play.”' },
  { from: 660, to: 798, text: '“Game & mic on separate tracks — mute your yelling in one click.”', accent: M.violet },
  { from: 806, to: 944, text: '“Export under 10 MB for Discord and drag the file straight out.”', accent: M.teal },
  { from: 954, to: 1068, text: '“VALORANT, TEKKEN 8, League — whatever’s on your monitor.”' },
  { from: 1076, to: 1196, text: '“Monitor capture by default: no game hooks, no anti-cheat headaches.”', accent: M.teal },
  { from: 1206, to: 1490, text: '“NVENC or x264, up to 144 fps, free on GitHub. Clutch now, clip later.”', accent: M.teal },
]

export const Tour: React.FC<{ layout: Layout; variant?: VariantId; posterFrame?: number }> = ({ layout, variant = 'v1-beat' }) => {
  const frame = useCurrentFrame()
  const meta = VARIANT_META[variant]
  const L = LAYOUTS[layout]
  const R = (shot: string, key: string) => rect(layout, shot, key)
  const P = (shot: string, key: string) => center(R(shot, key))
  const full = { x: L.width / 2, y: L.height / 2, z: 1 }
  const focus = (r: { x: number; y: number; w: number; h: number }, z: number) => ({ ...center(r), z })

  const newCard = R('03-library-new-clip', 'newCard')
  const video = R('10-editor-trimmed', 'video')
  const timeline = R('10-editor-trimmed', 'timeline')
  const audio = union(R('11-editor-audio', 'desktopAudio'), R('11-editor-audio', 'micVolume'), R('11-editor-audio', 'desktopVolume'))
  const exportArea = union(R('12-editor-size-menu', 'option10'), R('11-editor-audio', 'exportButton'), R('11-editor-audio', 'trimOriginal'))
  const exportSize = (R('14-export-complete', 'size') as unknown as { width: number; height: number }) ?? { width: 980, height: 760 }

  const appOpacity = interpolate(frame, [172, 196, 1398, 1414], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })

  const musicFile = variant === 'v3-vocal' ? 'flow-v3-vocal.mp3' : meta.music
  const musicStart = variant === 'v3-vocal' ? 6 : meta.musicStartSec
  const voCues = variant === 'v2-narrated' ? TOUR_VO_V2 : variant === 'v5-hype' ? TOUR_VO_V5 : []
  const sfxCues =
    variant === 'v4-tactile'
      ? [...TOUR_SFX, { from: 210, src: 'sfx/chat-pop.wav', vol: 0.7 }, { from: 730, src: 'sfx/chat-pop.wav', vol: 0.7 }, { from: 916, src: 'sfx/chat-pop.wav', vol: 0.7 }]
      : TOUR_SFX

  const gameVol = (f: number) => {
    const fadeOut = interpolate(f, [95, 130], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
    return meta.gameAudioVol * 0.8 * fadeOut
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
        fadeInFrames={14}
        fadeOutFrames={24}
        sfxGain={meta.sfxVol}
      />
      {variant === 'v4-tactile' || variant === 'v5-hype' ? <TactileBg tint={variant === 'v5-hype' ? 'pure' : 'slate'} /> : <Backdrop />}
      <AppScene
        layout={layout}
        fit={FIT}
        offsetY={OFFY}
        opacity={appOpacity}
        shots={[
          { name: '03-library-new-clip', at: 0 },
          { name: '02-library-hover', at: 330, fade: 8 },
          { name: '05-library-favorites', at: 400, fade: 8 },
          { name: '04-library-filter-game', at: 458, fade: 8 },
          { name: '09-editor', at: 512, fade: 10 },
          { name: '09b-editor-tagged', at: 562, fade: 10 },
          { name: '10-editor-trimmed', at: 606, fade: 20 },
          { name: '11-editor-audio', at: 720, fade: 6 },
          { name: '12-editor-size-menu', at: 804, fade: 5 },
          { name: '11-editor-audio', at: 834, fade: 5 },
          { name: '13-editor-exporting', at: 864, fade: 5 },
          { name: '13b-editor-exported', at: 896, fade: 8 },
          { name: '16-editor-tekken', at: 962, fade: 12 },
          { name: '17-editor-league', at: 1020, fade: 12 },
          { name: '18-settings-capture', at: 1080, fade: 12 },
          { name: '19-settings-games', at: 1134, fade: 8 },
          { name: '20-settings-quality', at: 1232, fade: 12 },
          { name: '22-settings-hotkey', at: 1322, fade: 12 },
        ]}
        cam={[
          { at: 0, ...full },
          { at: 590, ...full },
          { at: 618, ...focus(pad(union(timeline, { ...video, y: video.y + video.h * 0.55, h: video.h * 0.45 }), 20), 1.28), dur: 26 },
          { at: 692, ...focus(pad(union(timeline, { ...video, y: video.y + video.h * 0.55, h: video.h * 0.45 }), 20), 1.28) },
          { at: 714, ...focus(pad(audio, 60), 1.3), dur: 22 },
          { at: 780, ...focus(pad(audio, 60), 1.3) },
          { at: 800, ...focus(pad(exportArea, 80), 1.3), dur: 20 },
          { at: 900, ...focus(pad(exportArea, 80), 1.3) },
          { at: 922, ...full, dur: 22 },
          { at: 1080, ...full },
          { at: 1112, ...focus(pad(R('19-settings-games', 'recordSelect'), 180), 1.3), dur: 26 },
          { at: 1210, ...focus(pad(R('19-settings-games', 'recordSelect'), 180), 1.3) },
          { at: 1236, ...full, dur: 24 },
        ]}
        ptr={[
          { at: 250, x: newCard.x + newCard.w * 1.3, y: newCard.y + newCard.h * 1.2 },
          { at: 328, ...P('02-library-hover', 'card'), dur: 36 },
          { at: 396, ...P('01-library', 'favorites'), dur: 26, click: true },
          { at: 452, ...P('04-library-filter-game', 'gameFilter'), dur: 24, click: true },
          { at: 506, ...center(thumbOf(R('04-library-filter-game', 'card0'))), dur: 26, click: true },
          { at: 550, ...P('09-editor', 'tagInput'), dur: 26, click: true },
          { at: 572, ...P('09-editor', 'favorite'), dur: 14, click: true },
          { at: 600, x: R('09-editor', 'startMarker').x + 2, y: R('09-editor', 'startMarker').y + 4, dur: 24 },
          { at: 628, x: R('10-editor-trimmed', 'startMarker').x + 2, y: R('10-editor-trimmed', 'startMarker').y + 4, dur: 24 },
          { at: 712, ...P('11-editor-audio', 'mic'), dur: 26, click: true },
          { at: 800, ...P('11-editor-audio', 'sizeMenu'), dur: 26, click: true },
          { at: 830, ...P('12-editor-size-menu', 'option10'), dur: 20, click: true },
          { at: 860, ...P('11-editor-audio', 'exportButton'), dur: 22, click: true },
          { at: 896, x: P('11-editor-audio', 'exportButton').x + 120, y: P('11-editor-audio', 'exportButton').y + 80, dur: 16, hide: true },
          { at: 1112, ...P('18-settings-capture', 'recordSelect'), dur: 30 },
          { at: 1130, ...P('18-settings-capture', 'recordSelect'), dur: 1, click: true },
          { at: 1220, ...P('18-settings-capture', 'recordSelect'), dur: 1, hide: true },
        ]}
        spots={[
          { from: 212, to: 312, rect: newCard, radius: 12 },
          { from: 340, to: 392, rect: R('02-library-hover', 'card'), radius: 12, dim: 0.45 },
          { from: 726, to: 790, rect: pad(audio, 14), radius: 12 },
        ]}
        labels={[{ from: 226, to: 306, rect: newCard, text: 'Just saved · 5K Ace', side: 'top' }]}
        videos={[{ from: 636, to: 704, rect: video, src: 'ace-kills1to4.mp4', trimBefore: 14 }]}
      />
      <FloatingShot layout={layout} name="14-export-complete" from={912} to={958} width={exportSize.width} height={exportSize.height} scale={0.95} y={560} />

      {/* Opening title over blurred Sheriff Ace gameplay. */}
      <Sequence from={0} durationInFrames={92}>
        <Gameplay src="ace-kills1to4.mp4" trimBefore={0} blur={10} zoom={[1.1, 1.05]} len={92} fadeOut={[78, 92]} muted />
      </Sequence>
      <Brand from={6} to={88} tagline="Clutch now. Clip later." sub="Free & open-source game clipping for Windows" />

      {/* The save: 5K Sheriff Ace finish, hotkey, notification, then into the library. */}
      <Sequence from={84} durationInFrames={130}>
        <Gameplay
          src="ace-supercut.mp4"
          trimBefore={Math.round(3.1 * 30)}
          muted={false}
          volume={gameVol}
          zoom={[1.06, 1.0]}
          len={130}
          fadeIn={8}
          shrink={{ from: 92, to: 122, rect: stageRect(layout, thumbOf(newCard), undefined, FIT, OFFY) }}
          fadeOut={[116, 130]}
        />
      </Sequence>
      <KeyCap appear={146} press={158} />
      <SaveToast from={162} to={250} />

      <Caption from={96} to={176} title="Play normally. Hit your hotkey." sub="ClipVault keeps a rolling buffer of your last 2 minutes." x={80} y={60} />
      <Caption from={196} to={318} title="The clip lands in your library." sub="A plain MP4, named by date and game." x={CAP_X} />
      <Caption from={326} to={396} title="Hover to preview." sub="Clips play right in the grid." x={CAP_X} />
      <Caption from={400} to={512} title="Filter by game, tag or favorite." sub="Detected games are tagged automatically." x={CAP_X} />
      <Caption from={516} to={704} title="Tag it. Trim the ace." sub="Drag the handles to keep only the play." x={CAP_X} />
      <Caption from={708} to={792} title="Game and mic on separate tracks." sub="Mute or rebalance either one before export." x={CAP_X} pos="bottom" />
      <Caption from={796} to={958} title="Export under 10 MB for Discord." sub="H.264 or AV1, then drag the file anywhere." x={CAP_X} />
      <Caption from={962} to={1076} title="Whatever you play." sub="Monitor capture records anything on screen." x={CAP_X} />
      <Caption from={1080} to={1228} title="Anti-cheat friendly by default." sub="No game hooks or injection. Game-only capture is optional." x={CAP_X} pos="bottom" />
      <Caption from={1232} to={1318} title="NVENC or x264, up to 144 fps." sub="Pick the quality that fits your PC." x={CAP_X} />
      <Caption from={1322} to={1404} title="Change the hotkey. Start with Windows." sub="It sits in the tray until you need it." x={CAP_X} />

      {variant === 'v4-tactile' && frame >= 200 && frame <= 965 && (
        <div style={{ position: 'absolute', left: 48, bottom: 44 }}>
          <SquadChatStack
            w={390}
            messages={[
              { user: 'spoxx', color: '#facc15', text: '??????????????????', time: '10:38 PM', at: 205 },
              { user: 'theo', color: '#c084fc', text: 'please tell me you muted your mic', time: '10:39 PM', at: 726 },
              { user: 'mira', color: M.teal, text: '9.4 MB · mic off · dropped in #clips', time: '10:39 PM', badge: 'MP4', at: 914 },
            ]}
          />
        </div>
      )}

      {variant === 'v5-hype' && frame >= 180 && frame <= 1400 && (
        <div style={{ position: 'absolute', right: 44, top: 34 }}>
          <StatusBadge text="FREE · OPEN SOURCE · WINDOWS" at={180} dot={M.teal} />
        </div>
      )}

      {variant === 'v2-narrated' && <SubtitlePill cues={TOUR_SUBS_V2} bottom={26} />}

      <Brand from={1412} tagline="Clutch now. Clip later." sub="Free and open source · Windows 10 and 11 · github.com/ebrardushullovcii/ClipVault" />
    </AbsoluteFill>
  )
}
