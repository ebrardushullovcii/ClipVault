import React from 'react'
import { AbsoluteFill, Img, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion'
import { Center, Grain, Logo, M, SANS, Vignette, Words, expoOut, inOut, tw } from './kit'
import { ExportButton, Icon } from './ui'
import { DiscordLimitCard, DiscordVoicePill, SquadChatStack, StatusBadge, TactileBg, VoiceTurn } from './tactile'
import { Pointer } from '../components/Pointer'
import { AudioCue } from '../audio/AudioTrack'
import {
  AceGameplay,
  AudioMixer,
  ExportDiscord,
  HotkeySmash,
  LibraryWall,
  RiffMusicBed,
  SceneFade,
  TrimEditor,
} from './LaunchRiffs'

export const FINAL_PERSONAL_FRAMES = 2280 // 38s @ 60fps (Clip FIRST -> Talking -> Flow -> Discord 10MB -> Outro)
export const FINAL_TOUR_FRAMES = 3000 // 50s @ 60fps (Full 2-voice product tour + real 2x app screens)
export const FINAL_HERO_FRAMES = 720 // 12s @ 60fps (Visual-first 60fps loop for hero-wide & personal site card)
export const FINAL_TRIM_FRAMES = 1020 // 17s @ 60fps (Visual-first 60fps editor loop for trim-export-wide)

const CL = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

// ---------- HELPER SCENES ----------

const CleanOutro: React.FC<{ subtitle?: string }> = ({
  subtitle = 'No game hooks · Separate audio tracks · Free & open source · Windows 10 & 11',
}) => (
  <AbsoluteFill>
    <TactileBg tint="slate" />
    <Center>
      <Logo size={1.18} />
      <div style={{ height: 28 }} />
      <Words text="Clutch now. *Clip later.*" at={14} size={66} weight={700} />
      <div style={{ marginTop: 24, fontFamily: SANS, fontSize: 25, color: M.dim }}>{subtitle}</div>
    </Center>
  </AbsoluteFill>
)

// Real 2x Settings > Capture screenshot + verified technical pills for the Tour's anti-cheat / open-source chapter.
const SettingsAntiCheatScene: React.FC = () => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const winIn = spring({ frame: f - 6, fps, config: { damping: 18, stiffness: 135 } })
  const badges = [
    { label: 'DXGI MONITOR CAPTURE', at: 28, accent: M.teal },
    { label: 'ZERO GAME HOOKS', at: 44, accent: M.teal },
    { label: 'NVENC · AV1 / H.264', at: 60, accent: '#38bdf8' },
    { label: 'UP TO 144 FPS', at: 76, accent: '#38bdf8' },
    { label: 'GPL-2.0 OPEN SOURCE', at: 92, accent: '#a78bfa' },
  ]
  return (
    <AbsoluteFill>
      <TactileBg tint="slate" accent={M.teal} />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 48 }}>
        <Words text="No game hooks. *100% open source.*" at={6} out={520} size={78} />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 140,
          top: 178,
          width: 1120,
          height: 675,
          borderRadius: 18,
          overflow: 'hidden',
          border: '1px solid rgba(255,255,255,0.12)',
          boxShadow: '0 45px 120px rgba(0,0,0,0.68)',
          transform: `translateY(${(1 - winIn) * 44}px) scale(${0.95 + 0.05 * winIn})`,
          opacity: winIn,
        }}
      >
        <Img
          src={staticFile('shots/wide/18-settings-capture.png')}
          style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top left' }}
        />
      </div>
      <div
        style={{
          position: 'absolute',
          right: 110,
          top: 224,
          width: 490,
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        {badges.map((b, i) => {
          const s = spring({ frame: f - b.at, fps, config: { damping: 16, stiffness: 165 } })
          return (
            <div
              key={i}
              style={{
                padding: '18px 22px',
                borderRadius: 14,
                background: 'rgba(18,20,25,0.92)',
                border: `1px solid ${b.accent}44`,
                boxShadow: '0 18px 44px rgba(0,0,0,0.45)',
                display: 'flex',
                alignItems: 'center',
                gap: 14,
                fontFamily: 'Consolas, monospace',
                fontSize: 19,
                fontWeight: 700,
                letterSpacing: '0.06em',
                color: M.ink,
                opacity: s,
                transform: `translateX(${(1 - s) * 36}px)`,
              }}
            >
              <span style={{ width: 10, height: 10, borderRadius: '50%', background: b.accent, boxShadow: `0 0 12px ${b.accent}` }} />
              {b.label}
            </div>
          )
        })}
      </div>
    </AbsoluteFill>
  )
}

// Real 2x Tagged Editor frame for the start of FinalTrim (shows the live ClipVault editor + ACE tag).
const TagEditorIntro: React.FC = () => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const winIn = spring({ frame: f - 4, fps, config: { damping: 18, stiffness: 145 } })
  const zoom = tw(f, [0, 196], [1.0, 1.04], inOut)
  return (
    <AbsoluteFill>
      <TactileBg tint="slate" />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 44 }}>
        <Words text="Tag *your best plays.*" at={6} out={176} size={82} />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 200,
          top: 162,
          width: 1520,
          height: 855,
          borderRadius: 18,
          overflow: 'hidden',
          border: '1px solid rgba(255,255,255,0.12)',
          boxShadow: '0 48px 130px rgba(0,0,0,0.72)',
          opacity: winIn,
          transform: `translateY(${(1 - winIn) * 38}px) scale(${0.96 + 0.04 * winIn})`,
        }}
      >
        <Img
          src={staticFile('shots/wide/09b-editor-tagged.png')}
          style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${zoom})` }}
        />
        <div style={{ position: 'absolute', left: 320, top: 20 }}>
          <StatusBadge text="TAGGED: ACE · ★ FAVORITE" at={34} dot={M.gold} style={{ padding: '8px 16px', fontSize: 15 }} />
        </div>
      </div>
    </AbsoluteFill>
  )
}

// Fast 3.5-second Export payoff tailored for the 12s FinalHero loop.
const QuickExportPayoff: React.FC = () => {
  const f = useCurrentFrame()
  const { fps } = useVideoConfig()
  const click = 44
  const state: 0 | 1 | 2 = f < click + 2 ? 0 : f < click + 48 ? 1 : 2
  const done = spring({ frame: f - (click + 48), fps, config: { damping: 12, stiffness: 170 } })
  const chip = spring({ frame: f - (click + 56), fps, config: { damping: 16, stiffness: 135 } })
  const press = interpolate(f, [click - 2, click + 2, click + 8], [0, 1, 0], CL)

  return (
    <AbsoluteFill>
      <TactileBg tint="slate" />
      <AbsoluteFill style={{ alignItems: 'center', paddingTop: 58 }}>
        <Words text="Under 10 MB. *Ready for Discord.*" at={4} out={198} size={84} />
      </AbsoluteFill>
      <div
        style={{
          position: 'absolute',
          left: 960 - 290,
          top: 430,
          transform: `scale(${1 + 0.07 * done * (1 - tw(f, [click + 64, click + 90], [0, 1]))})`,
        }}
      >
        <ExportButton w={580} state={state} press={press} />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 960 - 400,
          top: 604,
          width: 800,
          opacity: chip,
          transform: `translateY(${(1 - chip) * 48}px)`,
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
      <div style={{ position: 'absolute', right: 64, top: 240 }}>
        <SquadChatStack
          w={410}
          messages={[
            { user: 'spoxx', color: '#facc15', text: '??????????????????', time: '10:39 PM', at: click + 62 },
            { user: 'jonah', color: '#38bdf8', text: 'cleanest sheriff ace ever', time: '10:39 PM', at: click + 84 },
          ]}
        />
      </div>
      <Pointer
        x={
          f < click + 12
            ? interpolate(f, [10, click - 4], [1320, 960 + 160], { ...CL, easing: expoOut })
            : interpolate(f, [click + 12, click + 38], [960 + 160, 1500], { ...CL, easing: expoOut })
        }
        y={
          f < click + 12
            ? interpolate(f, [10, click - 4], [840, 430 + 56], { ...CL, easing: expoOut })
            : interpolate(f, [click + 12, click + 38], [486, 860], { ...CL, easing: expoOut })
        }
        clicks={[click]}
        appear={8}
      />
    </AbsoluteFill>
  )
}

// ---------- 1. FINAL PERSONAL FILM (38s @ 60fps — CLIP FIRST, THEN TALKING!) ----------

export const FinalPersonalFilm: React.FC<{ posterFrame?: number }> = () => {
  const voiceCues: AudioCue[] = [
    { from: 368, src: 'intro/b1-ask.wav', dur: 82 }, // 0:06.1 -> 0:07.5
    { from: 458, src: 'intro/b1-ans.wav', dur: 90 }, // 0:07.6 -> 0:09.1
    { from: 1412, src: 'intro/b3-ask.wav', dur: 256 }, // 0:23.5 -> 0:27.8
    { from: 1676, src: 'intro/b3-ans.wav', dur: 118 }, // 0:27.9 -> 0:29.9
    { from: 1988, src: 'intro/b1-end.wav', dur: 46 }, // 0:33.1 -> 0:33.9
  ]
  const squadTurns: VoiceTurn[] = [
    { speaker: 'finn', color: '#38bdf8', from: 368, to: 450, line: '“Wait, did anyone clip that?”' },
    { speaker: 'ludo', color: M.teal, from: 458, to: 548, line: '“Yeah. I got it.”' },
  ]
  const discordTurns: VoiceTurn[] = [
    { speaker: 'finn', color: '#f87171', from: 1412, to: 1666, line: '“Hold on, it’s 200 MB — Discord won’t let me send it.”' },
    { speaker: 'ludo', color: M.teal, from: 1676, to: 1794, line: '“Just export it at ten.”' },
    { speaker: 'ludo', color: M.teal, from: 1988, to: 2048, line: '“Check Discord.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 546 + 44, src: 'sfx/key-thock.wav', vol: 0.96 },
    { from: 546 + 58, src: 'sfx/toast-chime.wav', vol: 0.82 },
    { from: 726, src: 'sfx/whoosh.wav', vol: 0.42 },
    { from: 956 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 956 + 92, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1186 + 70, src: 'sfx/mute-off.wav', vol: 0.94 },
    { from: 1404, src: 'sfx/mute-off.wav', vol: 0.68 },
    { from: 1786 + 52, src: 'sfx/ui-click.wav', vol: 0.7 },
    { from: 1786 + 112, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 1786 + 168, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 1786 + 188, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]

  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={542} startSec={4} baseVol={0.44} duckVol={0.11} voiceCues={voiceCues} sfxCues={sfxCues} />
      {/* Act 1: 5K Sheriff Ace FIRST — instant visual hook from frame 0! */}
      <Sequence from={0} durationInFrames={366}>
        <SceneFade dur={366} fin={1}>
          <AceGameplay dur={366} framed showCaptions={false} gameVol={0.96} trimStartSec={0.55} />
        </SceneFade>
      </Sequence>
      {/* Act 2: Discord Voice Card ("Wait, did anyone clip that?" / "Yeah. I got it.") */}
      <Sequence from={356} durationInFrames={200}>
        <SceneFade dur={200}>
          <Img
            src={staticFile('frames/ace-win.webp')}
            style={{ width: '100%', height: '100%', objectFit: 'cover', filter: 'blur(16px) brightness(0.22) saturate(0.7)' }}
          />
          <Center>
            <StatusBadge text="VOICE CHANNEL · #SQUAD" at={4} dot="#22c55e" style={{ marginBottom: 170 }} />
          </Center>
        </SceneFade>
      </Sequence>
      {/* Act 3: Beat Drops -> Hotkey -> Library -> Trim -> Mute Mic */}
      <Sequence from={546} durationInFrames={190}>
        <SceneFade dur={190}><HotkeySmash /></SceneFade>
      </Sequence>
      <Sequence from={726} durationInFrames={240}>
        <SceneFade dur={240}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={956} durationInFrames={240}>
        <SceneFade dur={240}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={1186} durationInFrames={220}>
        <SceneFade dur={220}><AudioMixer tint="slate" toggleFrame={70} /></SceneFade>
      </Sequence>
      {/* Act 4: Discord 200 MB Wall -> 9.4 MB Export + Squad Chat + "Check Discord." */}
      <Sequence from={1396} durationInFrames={400}>
        <SceneFade dur={400}>
          <TactileBg tint="obsidian" accent="#ef4444" />
          <Center style={{ paddingBottom: 110 }}>
            <DiscordLimitCard at={8} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={1786} durationInFrames={280}>
        <SceneFade dur={280}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      {/* Act 5: Outro */}
      <Sequence from={2056} durationInFrames={224}>
        <SceneFade dur={224} fout={1}><CleanOutro /></SceneFade>
      </Sequence>
      <DiscordVoicePill turns={squadTurns} position="center" />
      <DiscordVoicePill turns={discordTurns} position="bottom-left" />
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// ---------- 2. FINAL TOUR (50s @ 60fps — FULL 2-VOICE PRODUCT TOUR) ----------

export const FinalTour: React.FC<{ posterFrame?: number }> = () => {
  const voiceCues: AudioCue[] = [
    // Library / 2-min buffer Q&A
    { from: 548, src: 'intro/b4-ask.wav', dur: 140 }, // 9.1s -> 11.5s
    { from: 698, src: 'intro/b4-ans.wav', dur: 205 }, // 11.6s -> 15.1s
    // Screaming-mic mute gag
    { from: 1222, src: 'intro/b2-ask.wav', dur: 224 }, // 20.4s -> 24.1s
    { from: 1474, src: 'intro/b2-ans.wav', dur: 54 }, // 24.6s -> 25.5s
    // Discord 200 MB -> 10 MB gag + Check Discord
    { from: 1596, src: 'intro/b3-ask.wav', dur: 256 }, // 26.6s -> 30.9s
    { from: 1860, src: 'intro/b3-ans.wav', dur: 118 }, // 31.0s -> 33.0s
    { from: 2172, src: 'intro/b1-end.wav', dur: 46 }, // 36.2s -> 37.0s
    // Settings / Anti-cheat / Open source
    { from: 2258, src: 'intro/b5-ask.wav', dur: 132 }, // 37.6s -> 39.8s
    { from: 2400, src: 'intro/b5-ans.wav', dur: 306 }, // 40.0s -> 45.1s
    { from: 2716, src: 'intro/b5-sold.wav', dur: 70 }, // 45.3s -> 46.4s
  ]
  const turns: VoiceTurn[] = [
    { speaker: 'knox', color: '#38bdf8', from: 548, to: 688, line: '“Wait… you record every match now?”' },
    { speaker: 'brio', color: M.teal, from: 698, to: 903, line: '“Nah. Last two minutes. One key.”' },
    { speaker: 'knox', color: '#facc15', from: 1222, to: 1446, line: '“Dude, please tell me you muted your mic.”' },
    { speaker: 'brio', color: M.teal, from: 1474, to: 1538, line: '“Already off.”' },
    { speaker: 'finn', color: '#f87171', from: 1596, to: 1852, line: '“Hold on, it’s 200 MB — Discord won’t let me send it.”' },
    { speaker: 'ludo', color: M.teal, from: 1860, to: 1978, line: '“Just export it at ten.”' },
    { speaker: 'ludo', color: M.teal, from: 2172, to: 2226, line: '“Check Discord.”' },
    { speaker: 'finn', color: '#facc15', from: 2258, to: 2390, line: '“Wait — is this gonna trip anti-cheat?”' },
    { speaker: 'elio', color: M.teal, from: 2400, to: 2706, line: '“No hooks. Just records your monitor. It’s literally open source.”' },
    { speaker: 'finn', color: '#facc15', from: 2716, to: 2786, line: '“Oh. Send me the link.”' },
  ]
  const sfxCues: AudioCue[] = [
    { from: 346 + 44, src: 'sfx/key-thock.wav', vol: 0.96 },
    { from: 346 + 58, src: 'sfx/toast-chime.wav', vol: 0.84 },
    { from: 530, src: 'sfx/whoosh.wav', vol: 0.42 },
    { from: 910 + 24, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 910 + 92, src: 'sfx/ui-click.wav', vol: 0.65 },
    { from: 1200 + 258, src: 'sfx/mute-off.wav', vol: 1.0 }, // Right before "Already off."!
    { from: 1588, src: 'sfx/mute-off.wav', vol: 0.68 },
    { from: 1970 + 52, src: 'sfx/ui-click.wav', vol: 0.7 },
    { from: 1970 + 112, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 1970 + 168, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 1970 + 188, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]

  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={346} startSec={12} baseVol={0.40} duckVol={0.11} voiceCues={voiceCues} sfxCues={sfxCues} />
      {/* 1. Cold Open 5K Ace */}
      <Sequence from={0} durationInFrames={356}>
        <SceneFade dur={356} fin={1}>
          <AceGameplay dur={356} framed gameVol={0.94} trimStartSec={0.55} />
        </SceneFade>
      </Sequence>
      {/* 2. Hotkey */}
      <Sequence from={346} durationInFrames={194}>
        <SceneFade dur={194}><HotkeySmash /></SceneFade>
      </Sequence>
      {/* 3. Library + 2-Min Buffer Q&A */}
      <Sequence from={530} durationInFrames={390}>
        <SceneFade dur={390}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      {/* 4. Trim Editor */}
      <Sequence from={910} durationInFrames={300}>
        <SceneFade dur={300}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      {/* 5. Separate Audio Tracks + Screaming-Mic Gag */}
      <Sequence from={1200} durationInFrames={390}>
        <SceneFade dur={390}><AudioMixer tint="slate" toggleFrame={258} /></SceneFade>
      </Sequence>
      {/* 6. Discord 200 MB Wall -> 9.4 MB Export + Check Discord */}
      <Sequence from={1580} durationInFrames={400}>
        <SceneFade dur={400}>
          <TactileBg tint="obsidian" accent="#ef4444" />
          <Center style={{ paddingBottom: 110 }}>
            <DiscordLimitCard at={8} />
          </Center>
        </SceneFade>
      </Sequence>
      <Sequence from={1970} durationInFrames={280}>
        <SceneFade dur={280}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      {/* 7. Real 2x Capture Settings + Anti-Cheat / Open-Source Banter */}
      <Sequence from={2240} durationInFrames={560}>
        <SceneFade dur={560}><SettingsAntiCheatScene /></SceneFade>
      </Sequence>
      {/* 8. Outro */}
      <Sequence from={2790} durationInFrames={210}>
        <SceneFade dur={210} fout={1}>
          <CleanOutro subtitle="Free & open source (GPL-2.0) · Plain MP4s · Windows 10 & 11" />
        </SceneFade>
      </Sequence>
      <DiscordVoicePill turns={turns} position="bottom-left" />
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// ---------- 3. FINAL HERO (12s @ 60fps — VISUAL-FIRST LOOP FOR HERO-WIDE & PERSONAL CARD) ----------

export const FinalHero: React.FC<{ posterFrame?: number }> = () => {
  const sfxCues: AudioCue[] = [
    { from: 208 + 30, src: 'sfx/key-thock.wav', vol: 0.96 },
    { from: 208 + 44, src: 'sfx/toast-chime.wav', vol: 0.82 },
    { from: 328, src: 'sfx/whoosh.wav', vol: 0.42 },
    { from: 508 + 44, src: 'sfx/ui-click.wav', vol: 0.8 },
    { from: 508 + 92, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 508 + 106, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={0} startSec={4} baseVol={0.44} voiceCues={[]} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={216}>
        <SceneFade dur={216} fin={1}>
          <AceGameplay dur={216} framed showCaptions={false} gameVol={0.9} trimStartSec={3.25} />
        </SceneFade>
      </Sequence>
      <Sequence from={208} durationInFrames={128}>
        <SceneFade dur={128}><HotkeySmash press={30} /></SceneFade>
      </Sequence>
      <Sequence from={328} durationInFrames={188}>
        <SceneFade dur={188}><LibraryWall tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={508} durationInFrames={212}>
        <SceneFade dur={212} fout={1}><QuickExportPayoff /></SceneFade>
      </Sequence>
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}

// ---------- 4. FINAL TRIM (17s @ 60fps — VISUAL-FIRST EDITOR LOOP FOR TRIM-EXPORT-WIDE) ----------

export const FinalTrim: React.FC<{ posterFrame?: number }> = () => {
  const sfxCues: AudioCue[] = [
    { from: 34, src: 'sfx/ui-click.wav', vol: 0.7 },
    { from: 188 + 24, src: 'sfx/ui-click.wav', vol: 0.68 },
    { from: 188 + 92, src: 'sfx/ui-click.wav', vol: 0.68 },
    { from: 464 + 86, src: 'sfx/mute-off.wav', vol: 0.95 },
    { from: 728 + 52, src: 'sfx/ui-click.wav', vol: 0.72 },
    { from: 728 + 112, src: 'sfx/ui-click.wav', vol: 0.82 },
    { from: 728 + 168, src: 'sfx/export-done.wav', vol: 0.92 },
    { from: 728 + 188, src: 'sfx/chat-pop.wav', vol: 0.78 },
  ]
  return (
    <AbsoluteFill style={{ background: M.bg }}>
      <RiffMusicBed music="flow-v1-punchy.mp3" musicFrom={0} startSec={22} baseVol={0.42} voiceCues={[]} sfxCues={sfxCues} />
      <Sequence from={0} durationInFrames={196}>
        <SceneFade dur={196} fin={1}><TagEditorIntro /></SceneFade>
      </Sequence>
      <Sequence from={188} durationInFrames={284}>
        <SceneFade dur={284}><TrimEditor tint="slate" /></SceneFade>
      </Sequence>
      <Sequence from={464} durationInFrames={272}>
        <SceneFade dur={272}><AudioMixer tint="slate" toggleFrame={86} /></SceneFade>
      </Sequence>
      <Sequence from={728} durationInFrames={292}>
        <SceneFade dur={292} fout={1}><ExportDiscord tint="slate" showSquad /></SceneFade>
      </Sequence>
      <Vignette strength={0.36} />
      <Grain opacity={0.04} />
    </AbsoluteFill>
  )
}
