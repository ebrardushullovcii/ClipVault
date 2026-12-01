import React from 'react'
import { AbsoluteFill, Audio, Freeze, Img, OffthreadVideo, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion'
import { Center, Crop, Flash, Glass, Grain, Logo, M, SANS, Shockwave, Vignette, Words, expoOut, inOut, tw, useShake, backOut } from './kit'
import { AudioTracks, CLIPS, ClipCard, ExportButton, Icon, KeyBig, SizeMenu, Toast, TrimBar } from './ui'
import { DiscordLimitCard, DiscordVoicePill, DotMatrixWave, SpacedBanner, SquadChatStack, StatusBadge, TactileBg, VoiceTurn } from './tactile'
import { Pointer } from '../components/Pointer'
import { AudioCue } from '../audio/AudioTrack'

export type RiffId =
  | 'a1-seethat-punchy'
  | 'a2-clipthat-funk'
  | 'a3-gotthat-dark'
  | 'a4-recording-chill'
  | 'a5-v3intro-pure'
  | 'b1-two-friends'
  | 'b2-mic-mute-gag'
  | 'b3-discord-10mb-gag'
  | 'b4-cold-open-rewind'
  | 'b5-anticheat-paranoia'
  | 'final-mashup'

export const RIFF_FRAMES = 2160 // 36s @ 60fps
export const MASHUP_FRAMES = 2280 // 38s @ 60fps
const CL = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

export const SceneFade: React.FC<{ dur: number; children: React.ReactNode; fin?: number; fout?: number }> = ({
  dur,
  children,
  fin = 8,
  fout = 8,
}) => {
  const f = useCurrentFrame()
  const o = interpolate(f, [0, fin, dur - fout, dur], [0, 1, 1, 0], CL)
  const inT = fin > 1 ? tw(f, [0, fin + 4], [1, 0]) : 0
  const outT = fout > 1 ? tw(f, [dur - fout - 3, dur], [0, 1], inOut) : 0
  const scale = 1 + 0.018 * inT - 0.012 * outT
  return <AbsoluteFill style={{ opacity: o, transform: `scale(${scale})` }}>{children}</AbsoluteFill>
}

// Reusable dynamic music bed that can start late (after cold open or opener line) and smoothly duck during voice turns.
export const RiffMusicBed: React.FC<{
  music: string
  musicFrom: number
  startSec?: number
  baseVol: number
  duckVol?: number
  voiceCues: AudioCue[]
  sfxCues: AudioCue[]
}> = ({ music, musicFrom, startSec = 0, baseVol, duckVol = 0.14, voiceCues, sfxCues }) => {
  const { fps, durationInFrames } = useVideoConfig()
  const musicVolume = (localFrame: number) => {
    const absF = localFrame + musicFrom
    const fadeIn = interpolate(localFrame, [0, 18], [0, 1], CL)
    const fadeOut = interpolate(absF, [durationInFrames - 30, durationInFrames], [1, 0], CL)
    let duck = 0
    const ramp = 14
    for (const cue of voiceCues) {
      const len = cue.dur ?? 120
      const a = cue.from - ramp
      const b = cue.from
      const c = cue.from + len
      const d = cue.from + len + ramp
      if (absF >= a && absF <= d) {
        const k = absF < b ? (absF - a) / ramp : absF > c ? 1 - (absF - c) / ramp : 1
        if (k > duck) duck = k
      }
    }
    return Math.max(0, (baseVol + (duckVol - baseVol) * duck) * fadeIn * fadeOut)
  }

  return (
    <>
      <Sequence from={musicFrom}>
        <Audio src={staticFile(`audio/${music}`)} startFrom={Math.round(startSec * fps)} volume={musicVolume} />
      </Sequence>
      {voiceCues.map((c, i) => (
        <Sequence key={`v-${i}`} from={c.from}>
          <Audio src={staticFile(`audio/${c.src}`)} volume={c.vol ?? 1.0} />
        </Sequence>
      ))}
      {sfxCues.map((c, i) => (
        <Sequence key={`s-${i}`} from={c.from}>
          <Audio src={staticFile(`audio/${c.src}`)} volume={c.vol ?? 0.72} />
        </Sequence>
      ))}
    </>
  )
}

// ---------- SHARED HIGH-CRAFT SCENES (Fast rendering: pure TactileBg, zero heavy CSS blur blobs!) ----------

const HookText: React.FC<{ title: string; badge?: string; tint?: 'obsidian' | 'slate' | 'warm' | 'pure' }> = ({
  title,
  badge = 'PEARL · B MAIN · 5K ACE',
  tint = 'obsidian',
}) => (
  <AbsoluteFill>
    <TactileBg tint={tint} />
    <Center>
      {badge && <StatusBadge text={badge} at={4} style={{ marginBottom: 24 }} />}
      <Words text={title} at={8} out={88} size={134} />
    </Center>
  </AbsoluteFill>
)

export const AceGameplay: React.FC<{
  dur: number
  framed?: boolean
  flashes?: boolean
  gameVol?: number
  showCaptions?: boolean
  trimStartSec?: number
}> = ({ dur, framed = false, flashes = false, gameVol = 0.92, showCaptions = true, trimStartSec = 0.45 }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const z = tw(f, [0, dur], [1.05, 1.0], inOut)
  const panelIn = spring({ frame: f, fps, config: { damping: 20, stiffness: 145 } })
  const volFn = (frame: number) => gameVol * interpolate(frame, [0, 10, dur - 24, dur], [0, 1, 1, 0], CL)

  return (
    <AbsoluteFill>
      {framed && <TactileBg tint="slate" />}
      <div
        style={
          framed
            ? {
                position: 'absolute',
                left: 100,
                top: 80,
                width: 1720,
                height: 920,
                borderRadius: 22,
                overflow: 'hidden',
                boxShadow: '0 45px 120px rgba(0,0,0,0.72), 0 0 0 1px rgba(255,255,255,0.12)',
                transform: `scale(${0.96 + 0.04 * panelIn})`,
              }
            : { position: 'absolute', inset: 0, overflow: 'hidden' }
        }
      >
        <AbsoluteFill style={{ transform: `scale(${z})` }}>
          <OffthreadVideo
            src={staticFile('media/ace-supercut.mp4')}
            trimBefore={Math.round(trimStartSec * 60)}
            muted={false}
            volume={volFn}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </AbsoluteFill>
        <AbsoluteFill
          style={{
            background: 'linear-gradient(180deg, rgba(0,0,0,0.38) 0%, rgba(0,0,0,0.02) 30%, rgba(0,0,0,0.04) 68%, rgba(0,0,0,0.65) 100%)',
          }}
        />
        {flashes && (
          <>
            <Flash at={18} peak={0.16} dur={7} color="#00d4aa" />
            <Flash at={54} peak={0.16} dur={7} color="#00d4aa" />
            <Flash at={195} peak={0.2} dur={8} color="#ffffff" />
            <Flash at={306} peak={0.3} dur={12} color="#bffff0" />
          </>
        )}
      </div>
      {showCaptions && (
        <>
          <div style={{ position: 'absolute', left: framed ? 134 : 52, top: framed ? 112 : 44 }}>
            <StatusBadge text="ROLLING BUFFER · 2:00" at={10} dot="#ef4444" />
          </div>
          <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: framed ? 120 : 110 }}>
            <Words text="Nobody was recording." at={36} out={Math.min(170, dur - 140)} size={88} mode="blur" />
          </AbsoluteFill>
          <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: framed ? 120 : 110 }}>
            <Words text="ClipVault *was.*" at={Math.max(185, dur - 135)} out={dur - 12} size={110} mode="blur" />
          </AbsoluteFill>
        </>
      )}
    </AbsoluteFill>
  )
}

export const HotkeySmash: React.FC<{ headline?: string; press?: number }> = ({ headline = 'Hit *your hotkey.*', press = 44 }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const shake = useShake(press + 2, 22, 20)
  const drop = spring({ frame: f - 4, fps, config: { damping: 14, stiffness: 140 } })
  const toastIn = spring({ frame: f - (press + 14), fps, config: { damping: 18, stiffness: 155 } })
  return (
    <AbsoluteFill style={{ transform: `translate(${shake.x}px, ${shake.y}px)` }}>
      <Img
        src={staticFile('frames/ace-win.webp')}
        style={{ position: 'absolute', inset: -30, width: 'calc(100% + 60px)', height: 'calc(100% + 60px)', objectFit: 'cover', filter: 'blur(14px) brightness(0.42)' }}
      />
      <Shockwave at={press + 1} x={960} y={510} max={1420} />
      <Center style={{ paddingBottom: 54 }}>
        <div style={{ transform: `translateY(${(1 - drop) * -620}px) rotate(${(1 - drop) * -5}deg)` }}>
          <KeyBig size={285} press={press} />
        </div>
      </Center>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'flex-start', paddingTop: 76 }}>
        <Words text={headline} at={8} out={172} size={88} />
      </AbsoluteFill>
      <div style={{ position: 'absolute', right: 64, bottom: 58, transform: `translateX(${(1 - toastIn) * 740}px)` }}>
        <Toast w={620} />
      </div>
      <Flash at={press + 1} peak={0.3} color="#bffff0" />
    </AbsoluteFill>
  )
}

export const LibraryWall: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure' }> = ({ tint = 'obsidian' }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const shrink = tw(f, [0, 38], [0, 1], inOut)
  const cardW = 560
  const cardH = (cardW * 9) / 16
  const x = interpolate(shrink, [0, 1], [0, 960 - cardW / 2])
  const y = interpolate(shrink, [0, 1], [0, 540 - cardH / 2 - 48])
  const w = interpolate(shrink, [0, 1], [1920, cardW])
  const h = interpolate(shrink, [0, 1], [1080, cardH])
  const cardOn = tw(f, [32, 48], [0, 1])
  const pull = tw(f, [76, 134], [0, 1], inOut)
  const cardsW = 380

  return (
    <AbsoluteFill>
      <TactileBg tint={tint} />
      <AbsoluteFill style={{ perspective: 1800 }}>
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
            transformStyle: 'preserve-3d',
            transform: `translate(${-230 * pull}px, ${64 * pull}px) rotateX(${12 * pull}deg) rotateY(${-9 * pull}deg) scale(${1 - 0.1 * pull})`,
          }}
        >
          {CLIPS.slice(1).map((c, i) => {
            const col = (i + 1) % 4
            const row = Math.floor((i + 1) / 4)
            const s = spring({ frame: f - 84 - i * 4, fps, config: { damping: 18, stiffness: 130 } })
            const gx = 960 - (4 * cardsW + 3 * 28) / 2 + col * (cardsW + 28) + 230
            const gy = 250 + row * 470
            return (
              <div key={c.id} style={{ position: 'absolute', left: gx, top: gy + (1 - s) * 340, opacity: s }}>
                <ClipCard clip={c} w={cardsW} />
              </div>
            )
          })}
          <div
            style={{
              position: 'absolute',
              left: interpolate(pull, [0, 1], [960 - cardW / 2, 960 - (4 * cardsW + 3 * 28) / 2 + 230]),
              top: interpolate(pull, [0, 1], [540 - cardH / 2 - 48, 250]),
              opacity: cardOn,
              transformOrigin: 'top left',
            }}
          >
            <ClipCard clip={CLIPS[0]} w={cardW} glow={1 - pull * 0.45} thumbOverride={staticFile('frames/ace-kill4.webp')} />
          </div>
        </div>
      </AbsoluteFill>
      {cardOn < 1 && (
        <div style={{ position: 'absolute', left: x, top: y, width: w, height: h, borderRadius: 12 * shrink, overflow: 'hidden', opacity: 1 - cardOn }}>
          <Img src={staticFile('frames/ace-win.webp')} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        </div>
      )}
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 60 }}>
        <Words text="Straight to your *library.*" at={20} out={235} size={86} />
      </AbsoluteFill>
    </AbsoluteFill>
  )
}

export const TrimEditor: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure'; mutedVideo?: boolean }> = ({ tint = 'obsidian', mutedVideo = false }) => {
  const f = useCurrentFrame()
  const dur = 118.45
  const start = tw(f, [24, 80], [0, 101.45])
  const end = tw(f, [48, 102], [dur, 118.35])
  const playStart = 110
  const playhead = f < 80 ? start : f < playStart ? 101.45 : Math.min(118.35, 104.3 + (f - playStart) / 60)
  const panelIn = spring({ frame: f, fps: 60, config: { damping: 20, stiffness: 125 } })
  const trackX = 260
  const trackW = 1400
  const trackY = 868
  const hx = (t: number) => trackX + (t / dur) * trackW

  return (
    <AbsoluteFill>
      <TactileBg tint={tint} />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 50 }}>
        <Words text="Trim to *the ace.*" at={6} out={270} size={84} />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 1920 / 2 - 560,
          top: 188,
          width: 1120,
          height: 630,
          borderRadius: 18,
          overflow: 'hidden',
          boxShadow: '0 45px 120px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.12)',
          transform: `translateY(${(1 - panelIn) * 48}px) scale(${0.95 + 0.05 * panelIn})`,
          opacity: panelIn,
        }}
      >
        <Sequence from={0} durationInFrames={playStart} layout="none">
          <Freeze frame={28}>
            <OffthreadVideo src={staticFile('media/ace-kills1to4.mp4')} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          </Freeze>
        </Sequence>
        <Sequence from={playStart} layout="none">
          <OffthreadVideo src={staticFile('media/ace-kills1to4.mp4')} trimBefore={24} muted={mutedVideo} volume={0.42} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        </Sequence>
        <div style={{ position: 'absolute', left: 20, top: 18 }}>
          <StatusBadge text="TAG: ACE · ★ FAVORITE" at={18} dot={M.gold} style={{ padding: '7px 14px', fontSize: 15 }} />
        </div>
      </div>
      <div style={{ position: 'absolute', left: trackX, top: trackY - 38, opacity: panelIn }}>
        <TrimBar w={trackW} dur={dur} start={start} end={end} playhead={playhead} scale={1.28} />
      </div>
      <Pointer
        x={
          f < 52
            ? interpolate(f, [8, 24], [700, hx(0)], { ...CL, easing: expoOut })
            : f < 86
              ? hx(start)
              : f < 124
                ? interpolate(f, [86, 104], [hx(101.45), hx(end)], { ...CL, easing: expoOut })
                : interpolate(f, [124, 154], [hx(end), 1780], { ...CL, easing: expoOut })
        }
        y={trackY + 6}
        clicks={[24, 92]}
        appear={6}
      />
    </AbsoluteFill>
  )
}

export const AudioMixer: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure'; toggleFrame?: number }> = ({
  tint = 'obsidian',
  toggleFrame = 78,
}) => {
  const f = useCurrentFrame()
  const micOn = 1 - tw(f, [toggleFrame, toggleFrame + 9], [0, 1], inOut)
  const desk = tw(f, [toggleFrame + 36, toggleFrame + 72], [0.72, 0.92])
  const panelIn = spring({ frame: f - 4, fps: 60, config: { damping: 20, stiffness: 125 } })

  return (
    <AbsoluteFill>
      <TactileBg tint={tint} accent={M.violet} />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 54 }}>
        <Words text="Mute the mic. *Keep the game.*" at={6} out={320} size={84} />
      </AbsoluteFill>
      <div style={{ position: 'absolute', left: 130, top: 266, transform: `translateX(${(1 - panelIn) * -72}px)`, opacity: panelIn }}>
        <Glass pad={42}>
          <AudioTracks w={620} micOn={micOn} desktopVol={desk} micVol={0.72} />
        </Glass>
      </div>
      <div style={{ position: 'absolute', left: 880, top: 292, opacity: panelIn, display: 'flex', flexDirection: 'column', gap: 50 }}>
        <DotMatrixWave w={890} h={158} color={M.teal} level={0.85 + (desk - 0.72) * 0.5} seed={1} label="DESKTOP · GAME AUDIO" speed={1.25} />
        <DotMatrixWave w={890} h={158} color={M.violet} level={0.04 + 0.88 * micOn} seed={7} label={micOn > 0.5 ? 'MICROPHONE · LIVE' : 'MICROPHONE · MUTED'} speed={1.35} />
        <div style={{ fontFamily: SANS, fontSize: 25, color: M.dim, marginTop: -12 }}>
          Recorded as two separate tracks — turn off your mic without touching the game sound.
        </div>
      </div>
      <Pointer
        x={
          f < toggleFrame + 16
            ? interpolate(f, [Math.max(10, toggleFrame - 48), toggleFrame - 4], [760, 220], { ...CL, easing: expoOut })
            : interpolate(f, [toggleFrame + 16, toggleFrame + 44], [220, 420], { ...CL, easing: expoOut })
        }
        y={
          f < toggleFrame + 16
            ? interpolate(f, [Math.max(10, toggleFrame - 48), toggleFrame - 4], [900, 588], { ...CL, easing: expoOut })
            : interpolate(f, [toggleFrame + 16, toggleFrame + 44], [588, 920], { ...CL, easing: expoOut })
        }
        clicks={[toggleFrame]}
        appear={Math.max(8, toggleFrame - 52)}
      />
    </AbsoluteFill>
  )
}

export const ExportDiscord: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure'; showSquad?: boolean }> = ({
  tint = 'obsidian',
  showSquad = false,
}) => {
  const f = useCurrentFrame()
  const menuIn = spring({ frame: f - 8, fps: 60, config: { damping: 18, stiffness: 145 } })
  const sel = tw(f, [40, 56], [0, 1], backOut)
  const menuOut = tw(f, [80, 94], [0, 1], inOut)
  const click = 112
  const state: 0 | 1 | 2 = f < click + 2 ? 0 : f < click + 56 ? 1 : 2
  const done = spring({ frame: f - (click + 56), fps: 60, config: { damping: 12, stiffness: 165 } })
  const chip = spring({ frame: f - (click + 68), fps: 60, config: { damping: 16, stiffness: 125 } })
  const press = interpolate(f, [click - 2, click + 2, click + 8], [0, 1, 0], CL)

  return (
    <AbsoluteFill>
      <TactileBg tint={tint} />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 54 }}>
        <Words text="Under 10 MB. *Ready for Discord.*" at={6} out={252} size={84} />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 960 - 260,
          top: 270,
          opacity: menuIn * (1 - menuOut),
          transform: `translateY(${(1 - menuIn) * 34 - menuOut * 26}px) scale(${0.92 + 0.08 * menuIn})`,
        }}
      >
        <SizeMenu w={520} sel={sel} />
      </div>
      <div style={{ position: 'absolute', left: 960 - 290, top: 556, transform: `scale(${1 + 0.07 * done * (1 - tw(f, [click + 74, click + 102], [0, 1]))})` }}>
        <ExportButton w={580} state={state} press={press} />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 960 - 400,
          top: 720,
          width: 800,
          opacity: chip,
          transform: `translateY(${(1 - chip) * 52}px)`,
          display: 'flex',
          alignItems: 'center',
          gap: 18,
          padding: '18px 24px',
          borderRadius: 16,
          background: 'rgba(20,22,26,0.96)',
          border: '1px solid rgba(255,255,255,0.12)',
          boxShadow: '0 28px 70px rgba(0,0,0,0.55)',
          fontFamily: SANS,
          color: M.ink,
        }}
      >
        <Icon name="file" size={36} color={M.teal} />
        <div style={{ flex: 1, fontSize: 21, fontWeight: 600, fontFamily: 'Consolas, monospace' }}>2026-11-30_22-38-22_VALORANT.mp4</div>
        <div style={{ fontSize: 21, fontWeight: 800, color: '#04130f', background: M.teal, padding: '6px 14px', borderRadius: 999 }}>9.4 MB ✓</div>
      </div>
      {showSquad && (
        <div style={{ position: 'absolute', right: 64, top: 260 }}>
          <SquadChatStack
            w={410}
            messages={[
              { user: 'spoxx', color: '#facc15', text: '??????????????????', time: '10:39 PM', at: click + 72 },
              { user: 'jonah', color: '#38bdf8', text: 'cleanest sheriff ace ever', time: '10:39 PM', at: click + 98 },
            ]}
          />
        </div>
      )}
      <Pointer
        x={
          f < 66
            ? interpolate(f, [18, 46], [1300, 960 - 260 + 160], { ...CL, easing: expoOut })
            : f < click + 14
              ? interpolate(f, [84, click - 4], [960 - 260 + 160, 960 + 170], { ...CL, easing: expoOut })
              : interpolate(f, [click + 14, click + 44], [960 + 170, 1500], { ...CL, easing: expoOut })
        }
        y={
          f < 66
            ? interpolate(f, [18, 46], [900, 270 + 120], { ...CL, easing: expoOut })
            : f < click + 14
              ? interpolate(f, [84, click - 4], [390, 556 + 56], { ...CL, easing: expoOut })
              : interpolate(f, [click + 14, click + 44], [612, 910], { ...CL, easing: expoOut })
        }
        clicks={[52, click]}
        appear={14}
      />
    </AbsoluteFill>
  )
}

const AntiCheatSlide: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure' }> = ({ tint = 'obsidian' }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const draw = tw(f, [6, 52], [0, 1], inOut)
  const panel = spring({ frame: f - 14, fps, config: { damping: 20, stiffness: 115 } })
  return (
    <AbsoluteFill>
      <TactileBg tint={tint} />
      <AbsoluteFill style={{ perspective: 1600 }}>
        <div style={{ position: 'absolute', left: 990, top: 310, opacity: 0.94 * panel, transform: `rotateY(-18deg) rotateX(6deg) translateZ(${-140 + 140 * panel}px)` }}>
          <Crop shot="18-settings-capture" rect={{ x: 350, y: 70, w: 900, h: 420 }} scale={0.94} />
        </div>
      </AbsoluteFill>
      <div style={{ position: 'absolute', left: 140, top: 236 }}>
        <svg width={144} height={144} viewBox="0 0 24 24" fill="none" stroke={M.teal} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" style={{ filter: 'drop-shadow(0 0 22px rgba(0,212,170,0.55))' }}>
          <path pathLength={1} strokeDasharray={1} strokeDashoffset={1 - draw} d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
          <path pathLength={1} strokeDasharray={1} strokeDashoffset={1 - tw(f, [34, 54], [0, 1])} d="m9 12 2 2 4-4" />
        </svg>
        <div style={{ marginTop: 22 }}>
          <Words text="No hooks." at={8} size={96} align="left" />
          <Words text="No *injection.*" at={20} size={96} align="left" />
        </div>
        <div style={{ marginTop: 22, fontFamily: SANS, fontSize: 29, color: M.dim, opacity: tw(f, [34, 54], [0, 1]), maxWidth: 740 }}>
          Monitor capture by default. Anti-cheat friendly. 100% free &amp; open source.
        </div>
      </div>
    </AbsoluteFill>
  )
}

const FastSpecsSlide: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure' }> = ({ tint = 'obsidian' }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const phase = f < 115 ? 0 : 1
  const lf = phase === 0 ? f : f - 115
  return (
    <AbsoluteFill>
      <TactileBg tint={tint} accent={phase === 0 ? M.violet : M.teal} />
      {phase === 0 ? (
        <Center>
          <Words text="Up to *144 fps.* NVENC or x264." at={4} out={105} size={86} mode="pop" stagger={2} />
          <div style={{ fontFamily: SANS, fontWeight: 800, fontSize: 210, letterSpacing: -10, color: M.ink, lineHeight: 1, marginTop: 30 }}>
            {Math.round(tw(lf, [4, 34], [30, 144]))}
            <span style={{ fontSize: 74, color: M.teal, letterSpacing: -2 }}> fps</span>
          </div>
          <div style={{ display: 'flex', gap: 20, marginTop: 26 }}>
            {['AV1 · Smaller files', 'H.264 · Plays everywhere', 'Plain .mp4'].map((t, i) => {
              const s = spring({ frame: lf - 10 - i * 5, fps, config: { damping: 16, stiffness: 160 } })
              return (
                <div
                  key={t}
                  style={{
                    transform: `translateY(${(1 - s) * 28}px)`,
                    opacity: s,
                    padding: '13px 22px',
                    borderRadius: 14,
                    background: i === 0 ? M.teal : 'rgba(255,255,255,0.08)',
                    color: i === 0 ? '#04130f' : M.ink,
                    border: '1px solid rgba(255,255,255,0.12)',
                    fontFamily: SANS,
                    fontWeight: 700,
                    fontSize: 26,
                  }}
                >
                  {t}
                </div>
              )
            })}
          </div>
        </Center>
      ) : (
        <AntiCheatSlide tint={tint} />
      )}
      <Flash at={115} peak={0.12} dur={8} />
    </AbsoluteFill>
  )
}

const OutroSlide: React.FC<{ tint?: 'obsidian' | 'slate' | 'warm' | 'pure'; spaced?: boolean }> = ({ tint = 'obsidian', spaced = false }) => {
  const f = useCurrentFrame()
  const s = spring({ frame: f - 4, fps: 60, config: { damping: 16, stiffness: 120 } })
  return (
    <AbsoluteFill>
      <TactileBg tint={tint} />
      <Center>
        {spaced ? (
          <SpacedBanner text="CLIPVAULT" sub="CLUTCH NOW · CLIP LATER" at={4} size={104} />
        ) : (
          <>
            <div style={{ transform: `scale(${0.9 + 0.1 * s})`, opacity: s }}>
              <Logo size={1.15} />
            </div>
            <div style={{ height: 28 }} />
            <Words text="Clutch now. *Clip later.*" at={16} size={66} weight={700} />
          </>
        )}
        <div style={{ marginTop: 26, fontFamily: SANS, fontSize: 26, color: M.dim, opacity: tw(f, [32, 54], [0, 1]) }}>
          Free and open source · Windows 10 &amp; 11 · github.com/ebrardushullovcii/ClipVault
        </div>
      </Center>
    </AbsoluteFill>
  )
}

// ---------- STANDARD GROUP A FLOW (5 Clean Natural Male Openers -> 100% Pure Music!) ----------

const StandardFlow: React.FC<{
  hookTitle: string
  hookBadge: string
  tint: 'obsidian' | 'slate' | 'warm' | 'pure'
  framed?: boolean
  flashes?: boolean
  spacedOutro?: boolean
  showSquad?: boolean
  music: string
  musicFrom: number
  musicStartSec: number
  musicVol: number
  voiceCues: AudioCue[]
  voiceTurns?: VoiceTurn[]
}> = ({
  hookTitle,
  hookBadge,
  tint,
  framed = false,
  flashes = false,
  spacedOutro = false,
  showSquad = false,
  music,
  musicFrom,
  musicStartSec,
  musicVol,
  voiceCues,
  voiceTurns = [],
}) => {
  const sfxCues: AudioCue[] = [
    { from: 454 + 44, src: 'sfx/key-thock.wav', vol: 0.95 },
    { from: 454 + 58, src: 'sfx/toast-chime.wav', vol: 0.8 },
    { from: 644, src: 'sfx/whoosh.wav', vol: 0.42 },
    { from: 904 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 904 + 92, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1184 + 78, src: 'sfx/mute-off.wav', vol: 0.92 },
    { from: 1444 + 52, src: 'sfx/ui-click.wav', vol: 0.68 },
    { from: 1444 + 112, src: 'sfx/ui-click.wav', vol: 0.78 },
    { from: 1444 + 168, src: 'sfx/export-done.wav', vol: 0.88 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music={music} musicFrom={musicFrom} startSec={musicStartSec} baseVol={musicVol} voiceCues={voiceCues} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={116}>
        <SceneFade dur={116} fin={1} fout={10}><HookText title={hookTitle} badge={hookBadge} tint={tint} /></SceneFade>
      </Sequence>
      <Sequence from={104} durationInFrames={360}>
        <SceneFade dur={360}><AceGameplay dur={360} framed={framed} flashes={flashes} /></SceneFade>
      </Sequence>
      <Sequence from={454} durationInFrames={200}>
        <SceneFade dur={200}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={644} durationInFrames={270}>
        <SceneFade dur={270}><LibraryWall tint={tint} /></SceneFade>
      </Sequence>
      <Sequence from={904} durationInFrames={290}>
        <SceneFade dur={290}><TrimEditor tint={tint} /></SceneFade>
      </Sequence>
      <Sequence from={1184} durationInFrames={270}>
        <SceneFade dur={270}><AudioMixer tint={tint} /></SceneFade>
      </Sequence>
      <Sequence from={1444} durationInFrames={276}>
        <SceneFade dur={276}><ExportDiscord tint={tint} showSquad={showSquad} /></SceneFade>
      </Sequence>
      <Sequence from={1710} durationInFrames={270}>
        <SceneFade dur={270}><FastSpecsSlide tint={tint} /></SceneFade>
      </Sequence>
      <Sequence from={1970} durationInFrames={190}>
        <SceneFade dur={190} fout={1}><OutroSlide tint={tint} spaced={spacedOutro} /></SceneFade>
      </Sequence>
      {voiceTurns.length > 0 && <DiscordVoicePill turns={voiceTurns} position="top-right" />}
      <Vignette strength={0.38} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// ---------- GROUP B: 5 FULLY OUT-OF-THE-BOX 2-SPEAKER CONCEPTS ----------

// b1: Two Friends Call & Response ("Wait, did anyone clip that?" / "Yeah. I got it." -> beat drops -> "Check Discord.")
const RiffB1TwoFriends: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 12, src: 'intro/b1-ask.wav', dur: 82 },
    { from: 104, src: 'intro/b1-ans.wav', dur: 90 },
    { from: 1656, src: 'intro/b1-end.wav', dur: 46 },
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'finn', color: '#38bdf8', from: 12, to: 94, line: '“Wait, did anyone clip that?”' },
    { speaker: 'ludo', color: M.teal, from: 104, to: 192, line: '“Yeah. I got it.”' },
    { speaker: 'ludo', color: M.teal, from: 1656, to: 1712, line: '“Check Discord.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 540 + 44, src: 'sfx/key-thock.wav', vol: 0.95 },
    { from: 540 + 58, src: 'sfx/toast-chime.wav', vol: 0.8 },
    { from: 980 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1230 + 78, src: 'sfx/mute-off.wav', vol: 0.92 },
    { from: 1470 + 112, src: 'sfx/ui-click.wav', vol: 0.78 },
    { from: 1470 + 168, src: 'sfx/export-done.wav', vol: 0.88 },
    { from: 1646, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={186} startSec={4} baseVol={0.44} duckVol={0.18} voiceCues={voiceCues} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={200}>
        <SceneFade dur={200} fin={1}>
          <TactileBg tint="slate" />
          <Center>
            <StatusBadge text="VOICE CHANNEL · #SQUAD" at={4} dot="#22c55e" style={{ marginBottom: 170 }} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={188} durationInFrames={362}>
        <SceneFade dur={362}><AceGameplay dur={362} framed /></SceneFade>
      </Sequence>
      <Sequence from={540} durationInFrames={196}>
        <SceneFade dur={196}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={726} durationInFrames={264}>
        <SceneFade dur={264}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={980} durationInFrames={260}>
        <SceneFade dur={260}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1230} durationInFrames={250}>
        <SceneFade dur={250}><AudioMixer tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1470} durationInFrames={274}>
        <SceneFade dur={274}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      <Sequence from={1734} durationInFrames={246}>
        <SceneFade dur={246}><FastSpecsSlide tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1970} durationInFrames={190}>
        <SceneFade dur={190} fout={1}><OutroSlide tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={0} durationInFrames={205}>
        <DiscordVoicePill turns={turns.slice(0, 2)} position="center" />
      </Sequence>
      <Sequence from={1640} durationInFrames={120}>
        <DiscordVoicePill turns={[turns[2]]} position="bottom-left" />
      </Sequence>
      <Vignette strength={0.35} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// b2: The Screaming-Mic Reality Check (Opens COLD on Ace -> mid-film laughs "please tell me you muted your mic" -> clicks mic OFF -> "Already off.")
const RiffB2MicMuteGag: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 1126, src: 'intro/b2-ask.wav', dur: 224 }, // 18.77s -> 22.5s (laughing: "Dude, please tell me you muted your mic.")
    { from: 1368, src: 'intro/b2-ans.wav', dur: 54 },  // 22.8s -> 23.7s (deadpan: "Already off.")
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'knox', color: '#facc15', from: 1126, to: 1348, line: '“Dude, please tell me you muted your mic.”' },
    { speaker: 'brio', color: M.teal, from: 1368, to: 1432, line: '“Already off.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 356 + 44, src: 'sfx/key-thock.wav', vol: 0.95 },
    { from: 356 + 58, src: 'sfx/toast-chime.wav', vol: 0.8 },
    { from: 816 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1104 + 252, src: 'sfx/mute-off.wav', vol: 1.0 }, // Right before "Already off."!
    { from: 1476 + 112, src: 'sfx/ui-click.wav', vol: 0.78 },
    { from: 1476 + 168, src: 'sfx/export-done.wav', vol: 0.9 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      {/* Music starts right on the Hotkey Smash after cold-opening on raw Ace audio! */}
      <RiffMusicBed music="flow-v4-playful.mp3" musicFrom={356} startSec={0} baseVol={0.44} duckVol={0.1} voiceCues={voiceCues} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={366}>
        <SceneFade dur={366} fin={1}><AceGameplay dur={366} gameVol={0.96} /></SceneFade>
      </Sequence>
      <Sequence from={356} durationInFrames={200}>
        <SceneFade dur={200}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={546} durationInFrames={280}>
        <SceneFade dur={280}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={816} durationInFrames={298}>
        <SceneFade dur={298}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      {/* Extended AudioMixer so the full laugh + mic click + deadpan "Already off." lands cleanly! */}
      <Sequence from={1104} durationInFrames={382}>
        <SceneFade dur={382}><AudioMixer tint="slate" toggleFrame={252} /></SceneFade>
      </Sequence>
      <Sequence from={1476} durationInFrames={266}>
        <SceneFade dur={266}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      <Sequence from={1732} durationInFrames={246}>
        <SceneFade dur={246}><FastSpecsSlide tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1968} durationInFrames={192}>
        <SceneFade dur={192} fout={1}><OutroSlide tint="slate" /></SceneFade>
      </Sequence>
      <DiscordVoicePill turns={turns} position="bottom-left" />
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// b3: The Discord 10 MB Limit Gag ("Hold on, it's 200 MB, Discord won't let me send it." / "Just export it at ten." -> beat drops!)
const RiffB3Discord10MB: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 14, src: 'intro/b3-ask.wav', dur: 256 },   // 0.23s -> 4.5s
    { from: 278, src: 'intro/b3-ans.wav', dur: 118 },  // 4.63s -> 6.6s
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'finn', color: '#f87171', from: 14, to: 268, line: '“Hold on, it’s 200 MB — Discord won’t let me send it.”' },
    { speaker: 'elio', color: M.teal, from: 278, to: 394, line: '“Just export it at ten.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 10, src: 'sfx/mute-off.wav', vol: 0.7 },
    { from: 730 + 44, src: 'sfx/key-thock.wav', vol: 0.95 },
    { from: 730 + 58, src: 'sfx/toast-chime.wav', vol: 0.8 },
    { from: 1180 + 78, src: 'sfx/mute-off.wav', vol: 0.9 },
    { from: 1430 + 52, src: 'sfx/ui-click.wav', vol: 0.7 },
    { from: 1430 + 112, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 1430 + 168, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 1430 + 188, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v4-playful.mp3" musicFrom={396} startSec={0} baseVol={0.44} voiceCues={voiceCues} sfxCues={sfxCues} />
      {/* Opening 6.7s: Discord file-too-large card + 2 friends talking */}
      <Sequence from={0} durationInFrames={406}>
        <SceneFade dur={406} fin={1}>
          <TactileBg tint="obsidian" accent="#ef4444" />
          <Center style={{ paddingBottom: 110 }}>
            <DiscordLimitCard at={6} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={396} durationInFrames={344}>
        <SceneFade dur={344}><AceGameplay dur={344} framed /></SceneFade>
      </Sequence>
      <Sequence from={730} durationInFrames={196}>
        <SceneFade dur={196}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={916} durationInFrames={274}>
        <SceneFade dur={274}><TrimEditor tint="obsidian" /></SceneFade>
      </Sequence>
      <Sequence from={1180} durationInFrames={260}>
        <SceneFade dur={260}><AudioMixer tint="obsidian" /></SceneFade>
      </Sequence>
      <Sequence from={1430} durationInFrames={310}>
        <SceneFade dur={310}><ExportDiscord tint="obsidian" showSquad /></SceneFade>
      </Sequence>
      <Sequence from={1730} durationInFrames={250}>
        <SceneFade dur={250}><FastSpecsSlide tint="obsidian" /></SceneFade>
      </Sequence>
      <Sequence from={1970} durationInFrames={190}>
        <SceneFade dur={190} fout={1}><OutroSlide tint="obsidian" /></SceneFade>
      </Sequence>
      <DiscordVoicePill turns={turns} position="bottom-left" />
      <Vignette strength={0.38} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// b4: Cold-Open Raw Ace -> Tape-Rewind Freeze -> "Wait, you record every match now?" / "Nah. Last two minutes. One key." -> HEAVY BEAT DROP!
const RiffB4ColdOpenRewind: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 326, src: 'intro/b4-ask.wav', dur: 140 },  // 5.43s -> 7.77s
    { from: 478, src: 'intro/b4-ans.wav', dur: 205 },  // 7.97s -> 11.38s
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'knox', color: '#38bdf8', from: 326, to: 466, line: '“Wait… you record every match now?”' },
    { speaker: 'brio', color: M.teal, from: 478, to: 682, line: '“Nah. Last two minutes. One key.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 294, src: 'sfx/tape-rewind.wav', vol: 0.95 },
    { from: 690 + 44, src: 'sfx/key-thock.wav', vol: 1.0 },
    { from: 690 + 58, src: 'sfx/toast-chime.wav', vol: 0.85 },
    { from: 1126 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1370 + 78, src: 'sfx/mute-off.wav', vol: 0.95 },
    { from: 1610 + 112, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 1610 + 168, src: 'sfx/export-done.wav', vol: 0.9 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v5-hype.mp3" musicFrom={690} startSec={2} baseVol={0.44} voiceCues={voiceCues} sfxCues={sfxCues} />
      {/* Pure 5-second cold open on raw 5K Sheriff Ace — ZERO text, ZERO music! */}
      <Sequence from={0} durationInFrames={300}>
        <AceGameplay dur={300} showCaptions={false} gameVol={0.98} trimStartSec={1.85} />
      </Sequence>
      {/* Freeze-frame rewind stop-down with 2-speaker Q&A */}
      <Sequence from={294} durationInFrames={404}>
        <SceneFade dur={404} fin={4}>
          <Img src={staticFile('frames/ace-win.webp')} style={{ width: '100%', height: '100%', objectFit: 'cover', filter: 'brightness(0.38) saturate(0.75)' }} />
          <Flash at={0} peak={0.45} dur={10} color="#ffffff" />
          <Center style={{ paddingBottom: 150 }}>
            <StatusBadge text="◀◀  2:00 ROLLING BUFFER" at={8} dot={M.teal} style={{ marginBottom: 24 }} />
            <SpacedBanner text="NO FULL-MATCH RECORDINGS" sub="ONLY THE LAST 2 MINUTES" at={16} size={56} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={690} durationInFrames={196}>
        <SceneFade dur={196}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={876} durationInFrames={260}>
        <SceneFade dur={260}><LibraryWall tint="pure" /></SceneFade>
      </Sequence>
      <Sequence from={1126} durationInFrames={254}>
        <SceneFade dur={254}><TrimEditor tint="pure" /></SceneFade>
      </Sequence>
      <Sequence from={1370} durationInFrames={250}>
        <SceneFade dur={250}><AudioMixer tint="pure" /></SceneFade>
      </Sequence>
      <Sequence from={1610} durationInFrames={266}>
        <SceneFade dur={266}><ExportDiscord tint="pure" /></SceneFade>
      </Sequence>
      <Sequence from={1866} durationInFrames={120}>
        <SceneFade dur={120}><AntiCheatSlide tint="pure" /></SceneFade>
      </Sequence>
      <Sequence from={1976} durationInFrames={184}>
        <SceneFade dur={184} fout={1}><OutroSlide tint="pure" spaced /></SceneFade>
      </Sequence>
      <DiscordVoicePill turns={turns} position="bottom-left" />
      <Vignette strength={0.4} />
      <Grain opacity={0.045} />
    </AbsoluteFill>
  )
}

// b5: Anti-Cheat Paranoia ("Wait, is this gonna trip anti-cheat?" / "No hooks. Just records your monitor. It's literally open source." / "Oh. Send me the link.")
const RiffB5AntiCheat: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 548, src: 'intro/b5-ask.wav', dur: 132 },  // 9.13s -> 11.33s
    { from: 690, src: 'intro/b5-ans.wav', dur: 306 },  // 11.50s -> 16.60s
    { from: 1006, src: 'intro/b5-sold.wav', dur: 70 }, // 16.77s -> 17.93s
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'finn', color: '#facc15', from: 548, to: 678, line: '“Wait — is this gonna trip anti-cheat?”' },
    { speaker: 'elio', color: M.teal, from: 690, to: 994, line: '“No hooks. Just records your monitor. It’s literally open source.”' },
    { speaker: 'finn', color: '#facc15', from: 1006, to: 1084, line: '“Oh. Send me the link.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 356 + 44, src: 'sfx/key-thock.wav', vol: 0.95 },
    { from: 356 + 58, src: 'sfx/toast-chime.wav', vol: 0.8 },
    { from: 1100 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1380 + 78, src: 'sfx/mute-off.wav', vol: 0.92 },
    { from: 1640 + 112, src: 'sfx/ui-click.wav', vol: 0.78 },
    { from: 1640 + 168, src: 'sfx/export-done.wav', vol: 0.88 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v2-chill.mp3" musicFrom={0} startSec={2} baseVol={0.42} duckVol={0.13} voiceCues={voiceCues} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={366}>
        <SceneFade dur={366} fin={1}><AceGameplay dur={366} framed gameVol={0.9} /></SceneFade>
      </Sequence>
      <Sequence from={356} durationInFrames={196}>
        <SceneFade dur={196}><HotkeySmash /></SceneFade>
      </Sequence>
      {/* Featured Anti-Cheat Q&A scene right up front! */}
      <Sequence from={542} durationInFrames={568}>
        <SceneFade dur={568}><AntiCheatSlide tint="warm" /></SceneFade>
      </Sequence>
      <Sequence from={1100} durationInFrames={290}>
        <SceneFade dur={290}><TrimEditor tint="warm" /></SceneFade>
      </Sequence>
      <Sequence from={1380} durationInFrames={270}>
        <SceneFade dur={270}><AudioMixer tint="warm" /></SceneFade>
      </Sequence>
      <Sequence from={1640} durationInFrames={330}>
        <SceneFade dur={330}><ExportDiscord tint="warm" showSquad /></SceneFade>
      </Sequence>
      <Sequence from={1960} durationInFrames={200}>
        <SceneFade dur={200} fout={1}><OutroSlide tint="warm" /></SceneFade>
      </Sequence>
      <DiscordVoicePill turns={turns} position="bottom-left" />
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// Final Mashup: B1 opener ("Wait, did anyone clip that?" / "Yeah. I got it.") -> Ace + Hotkey + Library + Trim + Mute Mic -> B3 Discord 10 MB Wall ("Hold on, it's 200 MB..." / "Just export it at ten.") -> 9.4 MB Export + "Check Discord." -> Outro!
const RiffFinalMashup: React.FC = () => {
  const voiceCues: AudioCue[] = [
    { from: 12, src: 'intro/b1-ask.wav', dur: 82 },    // 0:00.2 -> 0:01.5
    { from: 102, src: 'intro/b1-ans.wav', dur: 90 },   // 0:01.7 -> 0:03.2
    { from: 1402, src: 'intro/b3-ask.wav', dur: 256 }, // 0:23.4 -> 0:27.6
    { from: 1666, src: 'intro/b3-ans.wav', dur: 118 }, // 0:27.8 -> 0:29.7
    { from: 1978, src: 'intro/b1-end.wav', dur: 46 },  // 0:33.0 -> 0:33.7
  ]
  const openingTurns: VoiceTurn[] = [
    { speaker: 'finn', color: '#38bdf8', from: 12, to: 94, line: '“Wait, did anyone clip that?”' },
    { speaker: 'ludo', color: M.teal, from: 102, to: 190, line: '“Yeah. I got it.”' },
  ]
  const discordTurns: VoiceTurn[] = [
    { speaker: 'finn', color: '#f87171', from: 1402, to: 1656, line: '“Hold on, it’s 200 MB — Discord won’t let me send it.”' },
    { speaker: 'ludo', color: M.teal, from: 1666, to: 1784, line: '“Just export it at ten.”' },
    { speaker: 'ludo', color: M.teal, from: 1978, to: 2040, line: '“Check Discord.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 536 + 44, src: 'sfx/key-thock.wav', vol: 0.96 },
    { from: 536 + 58, src: 'sfx/toast-chime.wav', vol: 0.82 },
    { from: 716, src: 'sfx/whoosh.wav', vol: 0.42 },
    { from: 946 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 946 + 92, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1176 + 70, src: 'sfx/mute-off.wav', vol: 0.94 },
    { from: 1394, src: 'sfx/mute-off.wav', vol: 0.68 },
    { from: 1776 + 52, src: 'sfx/ui-click.wav', vol: 0.7 },
    { from: 1776 + 112, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 1776 + 168, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 1776 + 188, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={184} startSec={4} baseVol={0.44} duckVol={0.11} voiceCues={voiceCues} sfxCues={sfxCues} />
      {/* Act 1: Discord Voice Opener */}
      <Sequence from={0} durationInFrames={196}>
        <SceneFade dur={196} fin={1}>
          <TactileBg tint="slate" />
          <Center>
            <StatusBadge text="VOICE CHANNEL · #SQUAD" at={4} dot="#22c55e" style={{ marginBottom: 170 }} />
          </Center>
        </SceneFade>
      </Sequence>
      {/* Act 2: 5K Ace -> Hotkey -> Library -> Trim -> Mute Mic */}
      <Sequence from={186} durationInFrames={360}>
        <SceneFade dur={360}><AceGameplay dur={360} framed /></SceneFade>
      </Sequence>
      <Sequence from={536} durationInFrames={190}>
        <SceneFade dur={190}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={716} durationInFrames={240}>
        <SceneFade dur={240}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={946} durationInFrames={240}>
        <SceneFade dur={240}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1176} durationInFrames={220}>
        <SceneFade dur={220}><AudioMixer tint="slate" toggleFrame={70} /></SceneFade>
      </Sequence>
      {/* Act 3: Discord 10 MB Wall -> 9.4 MB Export + Squad Chat + "Check Discord." */}
      <Sequence from={1386} durationInFrames={400}>
        <SceneFade dur={400}>
          <TactileBg tint="obsidian" accent="#ef4444" />
          <Center style={{ paddingBottom: 110 }}>
            <DiscordLimitCard at={8} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={1776} durationInFrames={280}>
        <SceneFade dur={280}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      {/* Act 4: Outro */}
      <Sequence from={2046} durationInFrames={234}>
        <SceneFade dur={234} fout={1}>
          <TactileBg tint="slate" />
          <Center>
            <Logo size={1.18} />
            <div style={{ height: 28 }} />
            <Words text="Clutch now. *Clip later.*" at={14} size={66} weight={700} />
            <div style={{ marginTop: 24, fontFamily: SANS, fontSize: 25, color: M.dim }}>
              No game hooks · Separate audio tracks · Free &amp; open source · Windows 10 &amp; 11
            </div>
          </Center>
        </SceneFade>
      </Sequence>
      <DiscordVoicePill turns={openingTurns} position="center" />
      <DiscordVoicePill turns={discordTurns} position="bottom-left" />
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

export const LaunchRiffs: React.FC<{ riff?: RiffId; posterFrame?: number }> = ({ riff = 'a1-seethat-punchy' }) => {
  switch (riff) {
    // --- GROUP A: 5 Natural Male Spoken Openers -> 100% Pure Music ---
    case 'a1-seethat-punchy':
      return (
        <StandardFlow
          hookTitle="Wait… did anyone *see that?*"
          hookBadge="PEARL · B MAIN · 5K ACE"
          tint="obsidian"
          music="flow-v1-punchy.mp3"
          musicFrom={100}
          musicStartSec={4}
          musicVol={0.44}
          voiceCues={[{ from: 8, src: 'intro/intro-r1-knox.wav', dur: 114 }]}
        />
      )
    case 'a2-clipthat-funk':
      return (
        <StandardFlow
          hookTitle="Did anyone *clip that?*"
          hookBadge="VALORANT · 5K SHERIFF ACE"
          tint="slate"
          framed
          showSquad
          music="flow-v4-playful.mp3"
          musicFrom={78}
          musicStartSec={0}
          musicVol={0.45}
          voiceCues={[{ from: 10, src: 'intro/intro-r2-brio.wav', dur: 70 }]}
        />
      )
    case 'a3-gotthat-dark':
      return (
        <StandardFlow
          hookTitle="Tell me you *got that.*"
          hookBadge="5K ACE · 2:00 BUFFER"
          tint="pure"
          flashes
          spacedOutro
          music="flow-v5-hype.mp3"
          musicFrom={102}
          musicStartSec={2}
          musicVol={0.45}
          voiceCues={[{ from: 8, src: 'intro/intro-r3-finn.wav', dur: 106 }]}
        />
      )
    case 'a4-recording-chill':
      return (
        <StandardFlow
          hookTitle="Nobody was recording. *ClipVault was.*"
          hookBadge="LOCAL · FREE · OPEN SOURCE"
          tint="warm"
          framed
          music="flow-v2-chill.mp3"
          musicFrom={82}
          musicStartSec={2}
          musicVol={0.42}
          voiceCues={[{ from: 8, src: 'intro/intro-r4-elio.wav', dur: 210 }]}
        />
      )
    case 'a5-v3intro-pure':
      return (
        <StandardFlow
          hookTitle="Did anyone *clip that?*"
          hookBadge="VALORANT · 5K SHERIFF ACE"
          tint="obsidian"
          music="flow-a5-v3intro-pure.mp3"
          musicFrom={0}
          musicStartSec={0}
          musicVol={0.56}
          voiceCues={[]}
        />
      )

    // --- GROUP B: 5 Out-of-the-Box 2-Speaker Creative Concepts ---
    case 'b1-two-friends':
      return <RiffB1TwoFriends />
    case 'b2-mic-mute-gag':
      return <RiffB2MicMuteGag />
    case 'b3-discord-10mb-gag':
      return <RiffB3Discord10MB />
    case 'b4-cold-open-rewind':
      return <RiffB4ColdOpenRewind />
    case 'b5-anticheat-paranoia':
      return <RiffB5AntiCheat />
    case 'final-mashup':
      return <RiffFinalMashup />
  }
}
