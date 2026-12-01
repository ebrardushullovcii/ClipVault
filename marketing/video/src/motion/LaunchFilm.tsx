import React from 'react'
import { AbsoluteFill, Freeze, Img, OffthreadVideo, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion'
import { Center, Crop, Flash, Glass, Grain, Logo, M, MeshBg, SANS, Shockwave, Vignette, Words, expoOut, inOut, tw, useShake, backOut } from './kit'
import { AudioTracks, CLIPS, ClipCard, ExportButton, Icon, KeyBig, SizeMenu, Toast, TrimBar } from './ui'
import { DotMatrixWave, SpacedBanner, SquadChatStack, StatusBadge, SubtitlePill, TactileBg } from './tactile'
import { Pointer } from '../components/Pointer'
import { AudioBed, AudioCue, VARIANT_META, VariantId } from '../audio/AudioTrack'

// 36 s launch film, 60 fps, 1920x1080. Supports 5 distinct creative variants!
export const LAUNCH_FRAMES = 2160
const CL = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

const SceneFade: React.FC<{ dur: number; children: React.ReactNode; fin?: number; fout?: number; crisp?: boolean }> = ({
  dur,
  children,
  fin = 10,
  fout = 10,
  crisp = false,
}) => {
  const f = useCurrentFrame()
  const o = interpolate(f, [0, fin, dur - fout, dur], [0, 1, 1, 0], CL)
  const inT = fin > 1 ? tw(f, [0, fin + 5], [1, 0]) : 0
  const outT = fout > 1 ? tw(f, [dur - fout - 4, dur], [0, 1], inOut) : 0
  const scale = crisp ? 1 + 0.02 * inT - 0.015 * outT : 1 + 0.04 * inT - 0.025 * outT
  const blur = crisp ? 0 : 9 * inT + 8 * outT
  return <AbsoluteFill style={{ opacity: o, transform: `scale(${scale})`, filter: blur > 0.2 ? `blur(${blur}px)` : undefined }}>{children}</AbsoluteFill>
}

const StageBg: React.FC<{ variant: VariantId; hue?: 'teal' | 'violet' | 'mix'; intensity?: number }> = ({ variant, hue = 'teal', intensity = 1 }) => {
  if (variant === 'v4-tactile') return <TactileBg tint="slate" accent={M.teal} />
  if (variant === 'v5-hype') return <TactileBg tint="pure" accent={hue === 'violet' ? M.violet : M.teal} />
  if (variant === 'v2-narrated') return <TactileBg tint="warm" accent={M.teal} />
  return (
    <>
      <TactileBg tint="obsidian" accent={hue === 'violet' ? M.violet : M.teal} />
      <MeshBg hue={hue} intensity={intensity * 0.55} />
    </>
  )
}

const Hook: React.FC<{ variant: VariantId }> = ({ variant }) => {
  if (variant === 'v5-hype') {
    return (
      <Center>
        <SpacedBanner text="FIVE BULLETS" sub="ONE SHERIFF · PEARL B MAIN" at={4} out={84} size={94} />
      </Center>
    )
  }
  if (variant === 'v3-vocal') {
    return (
      <Center>
        <StatusBadge text="VALORANT · 5K SHERIFF ACE" at={4} style={{ marginBottom: 26 }} />
        <Words text="Did anyone *clip that?*" at={12} out={86} size={136} />
      </Center>
    )
  }
  if (variant === 'v4-tactile') {
    return (
      <Center>
        <SquadChatStack
          w={560}
          messages={[
            { user: 'spoxx', color: '#facc15', text: '??????????????????', time: '10:38 PM', at: 6 },
            { user: 'jonah', color: '#38bdf8', text: 'bro PLEASE tell me you clipped that', time: '10:38 PM', at: 26 },
          ]}
          style={{ marginBottom: 38 }}
        />
        <Words text="You just hit *an ace.*" at={24} out={86} size={108} />
      </Center>
    )
  }
  return (
    <Center>
      <StatusBadge text="PEARL · B MAIN · 5K ACE" at={6} style={{ marginBottom: 24 }} />
      <Words text="You just hit *the ace.*" at={10} out={86} size={142} />
    </Center>
  )
}

const Gameplay: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const meta = VARIANT_META[variant]
  const z = tw(f, [0, 360], [1.06, 1.0], inOut)
  // Smooth game audio volume: strong during the 5 kills, gently tapers out at scene end
  const gameVol = (frame: number) => {
    const fadeIn = interpolate(frame, [0, 12], [0, 1], CL)
    const fadeOut = interpolate(frame, [330, 360], [1, 0], CL)
    return meta.gameAudioVol * fadeIn * fadeOut
  }

  // Framing: v4-tactile puts gameplay in a crisp studio window with REC BUFFER pill; others full-bleed
  const framed = variant === 'v4-tactile'
  const panelIn = spring({ frame: f, fps, config: { damping: 20, stiffness: 140 } })

  return (
    <AbsoluteFill>
      {framed && <StageBg variant={variant} />}
      <div
        style={
          framed
            ? {
                position: 'absolute',
                left: 110,
                top: 86,
                width: 1700,
                height: 908,
                borderRadius: 22,
                overflow: 'hidden',
                boxShadow: '0 50px 140px rgba(0,0,0,0.7), 0 0 0 1px rgba(255,255,255,0.12)',
                transform: `scale(${0.95 + 0.05 * panelIn})`,
              }
            : { position: 'absolute', inset: 0, overflow: 'hidden' }
        }
      >
        <AbsoluteFill style={{ transform: `scale(${z})` }}>
          {/* ace-supercut.mp4 is 7.45s @ 60fps: kills 1-4 (0..4.6s) + tight cut -> kill 5 ACE + knife (4.6..7.45s) */}
          <OffthreadVideo
            src={staticFile('media/ace-supercut.mp4')}
            trimBefore={Math.round(0.45 * 60)}
            muted={false}
            volume={gameVol}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </AbsoluteFill>
        <AbsoluteFill
          style={{
            background: 'linear-gradient(180deg, rgba(0,0,0,0.42) 0%, rgba(0,0,0,0.02) 30%, rgba(0,0,0,0.04) 68%, rgba(0,0,0,0.68) 100%)',
          }}
        />
        {/* Crisp micro-flashes on kills in v5-hype */}
        {variant === 'v5-hype' && (
          <>
            <Flash at={18} peak={0.18} dur={7} color="#00d4aa" />
            <Flash at={54} peak={0.18} dur={7} color="#00d4aa" />
            <Flash at={195} peak={0.22} dur={8} color="#ffffff" />
            <Flash at={306} peak={0.32} dur={12} color="#bffff0" />
          </>
        )}
      </div>

      {/* Live REC BUFFER badge in top-left */}
      <div style={{ position: 'absolute', left: framed ? 142 : 52, top: framed ? 116 : 44 }}>
        <StatusBadge text="ROLLING BUFFER · 2:00" at={10} dot="#ef4444" />
      </div>

      {/* Floating caption overlay */}
      <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: framed ? 124 : 114 }}>
        <Words text="Nobody was recording." at={42} out={175} size={90} mode="blur" />
      </AbsoluteFill>
      <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: framed ? 124 : 114 }}>
        <Words text="ClipVault *was.*" at={218} out={345} size={114} mode="blur" />
      </AbsoluteFill>
    </AbsoluteFill>
  )
}

const Smash: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const press = 46
  const shake = useShake(press + 2, variant === 'v4-tactile' ? 14 : 24, 22)
  const drop = spring({ frame: f - 4, fps, config: { damping: 14, stiffness: 135 } })
  const toastIn = spring({ frame: f - (press + 14), fps, config: { damping: 18, stiffness: 155 } })
  const blur = tw(f, [0, 36], [2, 16])

  return (
    <AbsoluteFill style={{ transform: `translate(${shake.x}px, ${shake.y}px)` }}>
      <Img
        src={staticFile('frames/ace-win.webp')}
        style={{
          position: 'absolute',
          inset: -40,
          width: 'calc(100% + 80px)',
          height: 'calc(100% + 80px)',
          objectFit: 'cover',
          filter: `blur(${blur}px) brightness(${0.75 - blur / 40})`,
        }}
      />
      <AbsoluteFill
        style={{
          background: 'radial-gradient(circle at 50% 48%, rgba(0,212,170,0.2), transparent 55%)',
          opacity: tw(f, [press, press + 28], [0, 1]),
        }}
      />
      <Shockwave at={press + 1} x={960} y={510} max={1480} />
      <Center style={{ paddingBottom: 60 }}>
        <div style={{ transform: `translateY(${(1 - drop) * -680}px) rotate(${(1 - drop) * -6}deg)` }}>
          <KeyBig size={290} press={press} />
        </div>
      </Center>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'flex-start', paddingTop: 78 }}>
        <Words
          text={variant === 'v3-vocal' ? 'Clutch now. *Clip later.*' : 'Hit *your hotkey.*'}
          at={8}
          out={180}
          size={88}
        />
      </AbsoluteFill>
      <div style={{ position: 'absolute', right: 64, bottom: 60, transform: `translateX(${(1 - toastIn) * 760}px)` }}>
        <Toast w={620} />
      </div>
      {variant === 'v4-tactile' && (
        <div style={{ position: 'absolute', left: 64, bottom: 60 }}>
          <SquadChatStack
            w={410}
            messages={[{ user: 'mira', color: M.teal, text: 'got it. last 2 min saved.', time: '10:38 PM', badge: 'MP4', at: press + 24 }]}
          />
        </div>
      )}
      <Flash at={press + 1} peak={0.32} color="#bffff0" />
    </AbsoluteFill>
  )
}

const Library: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const shrink = tw(f, [0, 42], [0, 1], inOut)
  const cardW = 560
  const cardH = (cardW * 9) / 16
  const x = interpolate(shrink, [0, 1], [0, 960 - cardW / 2])
  const y = interpolate(shrink, [0, 1], [0, 540 - cardH / 2 - 50])
  const w = interpolate(shrink, [0, 1], [1920, cardW])
  const h = interpolate(shrink, [0, 1], [1080, cardH])
  const cardOn = tw(f, [36, 52], [0, 1])
  const pull = tw(f, [84, 146], [0, 1], inOut)
  const tilt = variant === 'v4-tactile' ? { rx: 8 * pull, ry: -6 * pull } : { rx: 15 * pull, ry: -11 * pull }
  const cardsW = 380

  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue="teal" intensity={1.1} />
      <AbsoluteFill style={{ perspective: 1800 }}>
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
            transformStyle: 'preserve-3d',
            transform: `translate(${-230 * pull}px, ${64 * pull}px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) scale(${1 - 0.1 * pull})`,
          }}
        >
          {CLIPS.slice(1).map((c, i) => {
            const col = (i + 1) % 4
            const row = Math.floor((i + 1) / 4)
            const s = spring({ frame: f - 92 - i * 4, fps, config: { damping: 18, stiffness: 125 } })
            const gx = 960 - (4 * cardsW + 3 * 28) / 2 + col * (cardsW + 28) + 230
            const gy = 250 + row * 470
            return (
              <div key={c.id} style={{ position: 'absolute', left: gx, top: gy + (1 - s) * 380, opacity: s }}>
                <ClipCard clip={c} w={cardsW} />
              </div>
            )
          })}
          {/* New Sheriff Ace clip card */}
          <div
            style={{
              position: 'absolute',
              left: interpolate(pull, [0, 1], [960 - cardW / 2, 960 - (4 * cardsW + 3 * 28) / 2 + 230]),
              top: interpolate(pull, [0, 1], [540 - cardH / 2 - 50, 250]),
              opacity: cardOn,
              transform: `scale(${interpolate(pull, [0, 1], [1, cardsW / cardW])})`,
              transformOrigin: 'top left',
            }}
          >
            <ClipCard clip={CLIPS[0]} w={cardW} glow={1 - pull * 0.45} thumbOverride={staticFile('frames/ace-kill4.webp')} />
          </div>
        </div>
      </AbsoluteFill>
      {cardOn < 1 && (
        <div style={{ position: 'absolute', left: x, top: y, width: w, height: h, borderRadius: 12 * shrink, overflow: 'hidden', opacity: 1 - cardOn }}>
          <Img src={staticFile('frames/ace-win.webp')} style={{ width: '100%', height: '100%', objectFit: 'cover', filter: `blur(${12 * (1 - shrink)}px)` }} />
        </div>
      )}
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 62 }}>
        <Words
          text={variant === 'v4-tactile' ? 'Plain MP4s. *Auto-tagged.*' : 'Straight to your *library.*'}
          at={24}
          out={250}
          size={86}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  )
}

const Trim: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const dur = 118.45
  const start = tw(f, [26, 86], [0, 101.45])
  const end = tw(f, [50, 108], [dur, 118.35])
  const playStart = 116
  const playhead = f < 86 ? start : f < playStart ? 101.45 : Math.min(118.35, 104.3 + (f - playStart) / 60)
  const panelIn = spring({ frame: f, fps: 60, config: { damping: 20, stiffness: 120 } })
  const trackX = 260
  const trackW = 1400
  const trackY = 868
  const hx = (t: number) => trackX + (t / dur) * trackW

  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue="mix" />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 52 }}>
        <Words
          text={variant === 'v3-vocal' ? 'Trim out the fluff. *Keep the ace.*' : 'Trim to *the ace.*'}
          at={6}
          out={282}
          size={84}
        />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 1920 / 2 - 560,
          top: 190,
          width: 1120,
          height: 630,
          borderRadius: 18,
          overflow: 'hidden',
          boxShadow: '0 50px 140px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.12)',
          transform: `translateY(${(1 - panelIn) * 56}px) scale(${0.94 + 0.06 * panelIn})`,
          opacity: panelIn,
        }}
      >
        <Sequence from={0} durationInFrames={playStart} layout="none">
          <Freeze frame={28}>
            <OffthreadVideo src={staticFile('media/ace-kills1to4.mp4')} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          </Freeze>
        </Sequence>
        <Sequence from={playStart} layout="none">
          <OffthreadVideo
            src={staticFile('media/ace-kills1to4.mp4')}
            trimBefore={24}
            muted={variant === 'v2-narrated' || variant === 'v3-vocal'}
            volume={0.45}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </Sequence>
        <div style={{ position: 'absolute', left: 20, top: 18 }}>
          <StatusBadge text="TAG: ACE · ★ FAVORITE" at={20} dot={M.gold} style={{ padding: '7px 14px', fontSize: 15 }} />
        </div>
      </div>
      <div style={{ position: 'absolute', left: trackX, top: trackY - 38, opacity: panelIn }}>
        <TrimBar w={trackW} dur={dur} start={start} end={end} playhead={playhead} scale={1.28} />
      </div>
      <Pointer
        x={
          f < 54
            ? interpolate(f, [8, 26], [700, hx(0)], { ...CL, easing: expoOut })
            : f < 92
              ? hx(start)
              : f < 130
                ? interpolate(f, [92, 110], [hx(101.45), hx(end)], { ...CL, easing: expoOut })
                : interpolate(f, [130, 160], [hx(end), 1780], { ...CL, easing: expoOut })
        }
        y={trackY + 6}
        clicks={[26, 98]}
        appear={6}
      />
    </AbsoluteFill>
  )
}

const AudioScene: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const toggle = 78
  const micOn = 1 - tw(f, [toggle, toggle + 9], [0, 1], inOut)
  const desk = tw(f, [118, 152], [0.72, 0.92])
  const panelIn = spring({ frame: f - 4, fps: 60, config: { damping: 20, stiffness: 125 } })

  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue="violet" />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 56 }}>
        <Words text="Mute the mic. *Keep the game.*" at={6} out={246} size={84} />
      </AbsoluteFill>
      <div style={{ position: 'absolute', left: 130, top: 266, transform: `translateX(${(1 - panelIn) * -80}px)`, opacity: panelIn }}>
        <Glass pad={42}>
          <AudioTracks w={620} micOn={micOn} desktopVol={desk} micVol={0.72} />
        </Glass>
      </div>
      {/* Hex-inspired glowing dot-matrix audio pills! */}
      <div style={{ position: 'absolute', left: 880, top: 292, opacity: panelIn, display: 'flex', flexDirection: 'column', gap: 50 }}>
        <DotMatrixWave w={890} h={158} color={M.teal} level={0.85 + (desk - 0.72) * 0.5} seed={1} label="DESKTOP · GAME AUDIO" speed={1.25} />
        <DotMatrixWave w={890} h={158} color={M.violet} level={0.04 + 0.88 * micOn} seed={7} label={micOn > 0.5 ? 'MICROPHONE · LIVE' : 'MICROPHONE · MUTED'} speed={1.35} />
        <div style={{ fontFamily: SANS, fontSize: 25, color: M.dim, marginTop: -12 }}>
          Recorded as two separate tracks — turn off your yelling without losing a single headshot.
        </div>
      </div>
      {variant === 'v4-tactile' && (
        <div style={{ position: 'absolute', left: 130, bottom: 72 }}>
          <SquadChatStack
            w={540}
            messages={[{ user: 'theo', color: '#c084fc', text: 'thank god you muted your mic lol', time: '10:39 PM', at: toggle + 28 }]}
          />
        </div>
      )}
      <Pointer
        x={
          f < toggle + 18
            ? interpolate(f, [26, toggle - 4], [760, 220], { ...CL, easing: expoOut })
            : interpolate(f, [toggle + 18, toggle + 48], [220, 420], { ...CL, easing: expoOut })
        }
        y={
          f < toggle + 18
            ? interpolate(f, [26, toggle - 4], [900, 588], { ...CL, easing: expoOut })
            : interpolate(f, [toggle + 18, toggle + 48], [588, 920], { ...CL, easing: expoOut })
        }
        clicks={[toggle]}
        appear={22}
      />
    </AbsoluteFill>
  )
}

const ExportScene: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const menuIn = spring({ frame: f - 8, fps: 60, config: { damping: 18, stiffness: 140 } })
  const sel = tw(f, [42, 58], [0, 1], backOut)
  const menuOut = tw(f, [84, 98], [0, 1], inOut)
  const click = 116
  const state: 0 | 1 | 2 = f < click + 2 ? 0 : f < click + 58 ? 1 : 2
  const done = spring({ frame: f - (click + 58), fps: 60, config: { damping: 12, stiffness: 165 } })
  const chip = spring({ frame: f - (click + 72), fps: 60, config: { damping: 16, stiffness: 125 } })
  const press = interpolate(f, [click - 2, click + 2, click + 8], [0, 1, 0], CL)

  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue="teal" />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 56 }}>
        <Words
          text={variant === 'v3-vocal' ? 'Under 10 MB. *Drop it in the chat.*' : 'Under 10 MB. *Ready for Discord.*'}
          at={6}
          out={252}
          size={84}
        />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 960 - 260,
          top: 286,
          opacity: menuIn * (1 - menuOut),
          transform: `translateY(${(1 - menuIn) * 38 - menuOut * 28}px) scale(${0.9 + 0.1 * menuIn})`,
        }}
      >
        <SizeMenu w={520} sel={sel} />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 960 - 290,
          top: 560,
          transform: `scale(${1 + 0.07 * done * (1 - tw(f, [click + 76, click + 104], [0, 1]))})`,
        }}
      >
        <ExportButton w={580} state={state} press={press} />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 960 - 400,
          top: 724,
          width: 800,
          opacity: chip,
          transform: `translateY(${(1 - chip) * 56}px)`,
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
      {variant === 'v4-tactile' && (
        <div style={{ position: 'absolute', right: 70, top: 270 }}>
          <SquadChatStack
            w={410}
            messages={[
              { user: 'jonah', color: '#38bdf8', text: 'BRO WHAT WAS THAT 4TH FLICK', time: '10:40 PM', at: click + 78 },
              { user: 'spoxx', color: '#facc15', text: 'cleanest sheriff ace ever', time: '10:40 PM', at: click + 104 },
            ]}
          />
        </div>
      )}
      {/* Pointer clicks Export then moves cleanly out of the way! */}
      <Pointer
        x={
          f < 68
            ? interpolate(f, [18, 48], [1300, 960 - 260 + 160], { ...CL, easing: expoOut })
            : f < click + 14
              ? interpolate(f, [86, click - 4], [960 - 260 + 160, 960 + 170], { ...CL, easing: expoOut })
              : interpolate(f, [click + 14, click + 46], [960 + 170, 1480], { ...CL, easing: expoOut })
        }
        y={
          f < 68
            ? interpolate(f, [18, 48], [900, 286 + 120], { ...CL, easing: expoOut })
            : f < click + 14
              ? interpolate(f, [86, click - 4], [406, 560 + 56], { ...CL, easing: expoOut })
              : interpolate(f, [click + 14, click + 46], [616, 920], { ...CL, easing: expoOut })
        }
        clicks={[54, click]}
        appear={14}
      />
    </AbsoluteFill>
  )
}

const FastSpecs: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const phase = f < 88 ? 0 : f < 168 ? 1 : 2
  const lf = phase === 0 ? f : phase === 1 ? f - 88 : f - 168
  const draw = tw(lf, [4, 48], [0, 1], inOut)
  const panel = spring({ frame: lf - 12, fps, config: { damping: 20, stiffness: 120 } })

  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue={phase === 1 ? 'violet' : 'teal'} />
      {phase === 0 && (
        <Center>
          <Words text="Every game. *Tagged for you.*" at={4} out={78} size={96} mode="pop" stagger={2} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, justifyContent: 'center', maxWidth: 1280, marginTop: 52 }}>
            {['VALORANT', 'TEKKEN 8', 'League of Legends', 'Counter-Strike 2', 'Teamfight Tactics'].map((g, i) => {
              const s = spring({ frame: lf - 8 - i * 4, fps, config: { damping: 14, stiffness: 170 } })
              return (
                <div
                  key={g}
                  style={{
                    transform: `scale(${s})`,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 14,
                    padding: '16px 26px',
                    borderRadius: 14,
                    background: 'rgba(168,85,247,0.16)',
                    border: '1px solid rgba(192,132,252,0.28)',
                    color: M.purple,
                    fontFamily: SANS,
                    fontWeight: 600,
                    fontSize: 36,
                  }}
                >
                  <Icon name="gamepad" size={34} /> {g}
                </div>
              )
            })}
          </div>
        </Center>
      )}
      {phase === 1 && (
        <Center>
          <Words text="Up to *144 fps.* NVENC or x264." at={88 + 4} out={168 - 10} size={86} mode="pop" stagger={2} />
          <div style={{ fontFamily: SANS, fontWeight: 800, fontSize: 220, letterSpacing: -10, color: M.ink, lineHeight: 1, marginTop: 34 }}>
            {Math.round(tw(lf, [4, 34], [30, 144]))}
            <span style={{ fontSize: 78, color: M.teal, letterSpacing: -2 }}> fps</span>
          </div>
          <div style={{ display: 'flex', gap: 22, marginTop: 28 }}>
            {['AV1 · Smaller files', 'H.264 · Plays everywhere', 'Plain .mp4'].map((t, i) => {
              const s = spring({ frame: lf - 12 - i * 5, fps, config: { damping: 16, stiffness: 160 } })
              return (
                <div
                  key={t}
                  style={{
                    transform: `translateY(${(1 - s) * 32}px)`,
                    opacity: s,
                    padding: '14px 24px',
                    borderRadius: 14,
                    background: i === 0 ? M.teal : 'rgba(255,255,255,0.08)',
                    color: i === 0 ? '#04130f' : M.ink,
                    border: '1px solid rgba(255,255,255,0.12)',
                    fontFamily: SANS,
                    fontWeight: 700,
                    fontSize: 28,
                  }}
                >
                  {t}
                </div>
              )
            })}
          </div>
        </Center>
      )}
      {phase === 2 && (
        <AbsoluteFill>
          <AbsoluteFill style={{ perspective: 1600 }}>
            <div style={{ position: 'absolute', left: 990, top: 310, opacity: 0.92 * panel, transform: `rotateY(-20deg) rotateX(6deg) translateZ(${-160 + 160 * panel}px)` }}>
              <Crop shot="18-settings-capture" rect={{ x: 350, y: 70, w: 900, h: 420 }} scale={0.94} />
            </div>
          </AbsoluteFill>
          <div style={{ position: 'absolute', left: 140, top: 240 }}>
            <svg width={148} height={148} viewBox="0 0 24 24" fill="none" stroke={M.teal} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" style={{ filter: 'drop-shadow(0 0 22px rgba(0,212,170,0.55))' }}>
              <path pathLength={1} strokeDasharray={1} strokeDashoffset={1 - draw} d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
              <path pathLength={1} strokeDasharray={1} strokeDashoffset={1 - tw(lf, [32, 52], [0, 1])} d="m9 12 2 2 4-4" />
            </svg>
            <div style={{ marginTop: 24 }}>
              <Words text="No hooks." at={168 + 6} size={96} align="left" />
              <Words text="No *injection.*" at={168 + 18} size={96} align="left" />
            </div>
            <div style={{ marginTop: 22, fontFamily: SANS, fontSize: 30, color: M.dim, opacity: tw(lf, [34, 54], [0, 1]), maxWidth: 740 }}>
              Monitor capture by default. Anti-cheat friendly. 100% free &amp; local.
            </div>
          </div>
        </AbsoluteFill>
      )}
      <Flash at={88} peak={0.12} dur={8} />
      <Flash at={168} peak={0.12} dur={8} />
    </AbsoluteFill>
  )
}

const Outro: React.FC<{ variant: VariantId }> = ({ variant }) => {
  const f = useCurrentFrame()
  const s = spring({ frame: f - 4, fps: 60, config: { damping: 16, stiffness: 120 } })
  return (
    <AbsoluteFill>
      <StageBg variant={variant} hue="teal" intensity={1.3} />
      <Center>
        {variant === 'v5-hype' ? (
          <SpacedBanner text="CLIPVAULT" sub="CLUTCH NOW · CLIP LATER" at={4} size={108} />
        ) : (
          <>
            <div style={{ transform: `scale(${0.9 + 0.1 * s})`, opacity: s }}>
              <Logo size={1.15} />
            </div>
            <div style={{ height: 30 }} />
            <Words text="Clutch now. *Clip later.*" at={18} size={66} weight={700} />
          </>
        )}
        <div style={{ marginTop: 28, fontFamily: SANS, fontSize: 27, color: M.dim, opacity: tw(f, [36, 58], [0, 1]) }}>
          Free and open source · Windows 10 &amp; 11 · github.com/ebrardushullovcii/ClipVault
        </div>
      </Center>
    </AbsoluteFill>
  )
}

const SCENES: [number, number, React.FC<{ variant: VariantId }>][] = [
  [0, 98, Hook],
  [84, 360, Gameplay],
  [432, 200, Smash],
  [618, 280, Library],
  [884, 304, Trim],
  [1174, 272, AudioScene],
  [1432, 276, ExportScene],
  [1694, 310, FastSpecs],
  [1990, 170, Outro],
]

// Synchronized tactile UI SFX cues (60 fps)
const LAUNCH_SFX: AudioCue[] = [
  { from: 432 + 46, src: 'sfx/key-thock.wav', vol: 1.0 },
  { from: 432 + 60, src: 'sfx/toast-chime.wav', vol: 0.85 },
  { from: 618, src: 'sfx/whoosh.wav', vol: 0.45 },
  { from: 884 + 26, src: 'sfx/ui-click.wav', vol: 0.65 },
  { from: 884 + 98, src: 'sfx/ui-click.wav', vol: 0.65 },
  { from: 1174 + 78, src: 'sfx/mute-off.wav', vol: 0.95 },
  { from: 1432 + 54, src: 'sfx/ui-click.wav', vol: 0.7 },
  { from: 1432 + 116, src: 'sfx/ui-click.wav', vol: 0.8 },
  { from: 1432 + 174, src: 'sfx/export-done.wav', vol: 0.9 },
  { from: 1694, src: 'sfx/whoosh.wav', vol: 0.4 },
]

const TACTILE_EXTRA_SFX: AudioCue[] = [
  { from: 6, src: 'sfx/chat-pop.wav', vol: 0.75 },
  { from: 26, src: 'sfx/chat-pop.wav', vol: 0.75 },
  { from: 432 + 70, src: 'sfx/chat-pop.wav', vol: 0.7 },
  { from: 1174 + 106, src: 'sfx/chat-pop.wav', vol: 0.75 },
  { from: 1432 + 194, src: 'sfx/chat-pop.wav', vol: 0.75 },
  { from: 1432 + 220, src: 'sfx/chat-pop.wav', vol: 0.75 },
]

// Measured non-overlapping VO cues for v2-narrated (60 fps)
const LAUNCH_VO_V2: AudioCue[] = [
  { from: 16, src: 'vo/launch-v2-01.mp3', dur: 265 },      // 0.27s -> 4.68s
  { from: 312, src: 'vo/launch-v2-02.mp3', dur: 82 },      // 5.20s -> 6.57s
  { from: 436, src: 'vo/launch-v2-03.mp3', dur: 306 },     // 7.27s -> 12.37s
  { from: 748, src: 'vo/launch-v2-04.mp3', dur: 196 },     // 12.47s -> 15.73s
  { from: 954, src: 'vo/launch-v2-05.mp3', dur: 164 },     // 15.90s -> 18.63s
  { from: 1180, src: 'vo/launch-v2-06.mp3', dur: 242 },    // 19.67s -> 23.70s
  { from: 1444, src: 'vo/launch-v2-07.mp3', dur: 186 },    // 24.07s -> 27.17s
  { from: 1714, src: 'vo/launch-v2-08.mp3', dur: 400 },    // 28.57s -> 35.23s
]

// Measured non-overlapping punchy drops for v5-hype (60 fps)
const LAUNCH_VO_V5: AudioCue[] = [
  { from: 8, src: 'vo/launch-v5-01.mp3', dur: 150 },
  { from: 444, src: 'vo/launch-v5-02.mp3', dur: 68 },
  { from: 636, src: 'vo/launch-v5-03.mp3', dur: 78 },
  { from: 904, src: 'vo/launch-v5-04.mp3', dur: 58 },
  { from: 1190, src: 'vo/launch-v5-05.mp3', dur: 90 },
  { from: 1450, src: 'vo/launch-v5-06.mp3', dur: 186 },
  { from: 1842, src: 'vo/launch-v5-07.mp3', dur: 146 },
  { from: 2002, src: 'vo/launch-v5-08.mp3', dur: 152 },
]

const SUBS_V2 = [
  { from: 16, to: 280, text: '“You just hit a Sheriff ace. And of course, nobody was recording.”' },
  { from: 312, to: 410, text: '“Good thing ClipVault was.”', accent: M.teal },
  { from: 436, to: 735, text: '“2-minute rolling buffer in your tray. Hit your hotkey — saved.”' },
  { from: 748, to: 940, text: '“Straight to your library as a plain MP4, tagged by game.”' },
  { from: 954, to: 1130, text: '“Trim out the boring walking around — keep just the kills.”' },
  { from: 1180, to: 1420, text: '“Mute your mic track — keep the game audio crisp.”', accent: M.violet },
  { from: 1444, to: 1640, text: '“Export under 10 MB so Discord doesn’t complain.”', accent: M.teal },
  { from: 1714, to: 2120, text: '“No game hooks. Free & open source. Clutch now, clip later.”', accent: M.teal },
]

const SUBS_V3 = [
  { from: 30, to: 240, text: '♪  Did anyone clip that?  ♪', accent: M.teal },
  { from: 340, to: 760, text: '♪  Clutch now, clip later — straight in the vault  ♪', accent: M.teal },
  { from: 860, to: 1180, text: '♪  Trim out the fluff, keep the play you want  ♪', accent: M.teal },
  { from: 1220, to: 1580, text: '♪  Mute your screaming mic, keep the game sound crisp  ♪', accent: M.violet },
  { from: 1640, to: 2040, text: '♪  Under ten megs flat, drop it right in the chat  ♪', accent: M.teal },
]

export const LaunchFilm: React.FC<{ variant?: VariantId; posterFrame?: number }> = ({ variant = 'v1-beat' }) => {
  const meta = VARIANT_META[variant]
  const voCues = variant === 'v2-narrated' ? LAUNCH_VO_V2 : variant === 'v5-hype' ? LAUNCH_VO_V5 : []
  const sfxCues = variant === 'v4-tactile' ? [...LAUNCH_SFX, ...TACTILE_EXTRA_SFX] : LAUNCH_SFX

  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <AudioBed
        music={meta.music}
        startSec={meta.musicStartSec}
        baseVol={meta.musicVol}
        duckVol={meta.duckVol}
        voCues={voCues}
        sfxCues={sfxCues}
        sfxGain={meta.sfxVol}
      />
      <StageBg variant={variant} intensity={0.6} />
      {SCENES.map(([from, dur, C], i) => (
        <Sequence key={i} from={from} durationInFrames={dur}>
          <SceneFade dur={dur} fin={i === 0 ? 1 : 10} fout={i === SCENES.length - 1 ? 1 : 10} crisp={variant === 'v4-tactile' || variant === 'v5-hype'}>
            <C variant={variant} />
          </SceneFade>
        </Sequence>
      ))}
      {variant === 'v2-narrated' && <SubtitlePill cues={SUBS_V2} bottom={38} />}
      {variant === 'v3-vocal' && <SubtitlePill cues={SUBS_V3} bottom={38} />}
      <Vignette strength={variant === 'v4-tactile' ? 0.32 : 0.44} />
      <Grain opacity={0.045} />
    </AbsoluteFill>
  )
}
