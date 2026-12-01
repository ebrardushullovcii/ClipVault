// Kit-Langton / Anomaly-inspired tactile motion components for ClipVault videos.
import React from 'react'
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'
import { M, SANS, UI_FONT, tw } from './kit'

const CL = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const MONO = '"Cascadia Mono", "JetBrains Mono", Consolas, monospace'

// Clean matte studio canvas with fine architectural dot grid (no muddy neon blobs).
export const TactileBg: React.FC<{
  tint?: 'obsidian' | 'slate' | 'warm' | 'pure'
  accent?: string
}> = ({ tint = 'obsidian', accent = M.teal }) => {
  const bg =
    tint === 'pure'
      ? '#050608'
      : tint === 'slate'
        ? '#0b0e12'
        : tint === 'warm'
          ? '#0c0c0e'
          : '#080a0d'
  return (
    <AbsoluteFill style={{ background: bg, overflow: 'hidden' }}>
      <AbsoluteFill
        style={{
          backgroundImage: 'radial-gradient(rgba(255,255,255,0.085) 1px, transparent 1px)',
          backgroundSize: '28px 28px',
          maskImage: 'radial-gradient(ellipse 75% 75% at 50% 48%, black 35%, transparent 95%)',
        }}
      />
      <AbsoluteFill
        style={{
          background: `radial-gradient(900px 520px at 50% -10%, ${accent}1f, transparent 70%), radial-gradient(760px 460px at 85% 110%, ${accent}14, transparent 70%)`,
        }}
      />
    </AbsoluteFill>
  )
}

// Glowing dot-matrix LED waveform pill inspired by Kit Langton's Hex animation.
export const DotMatrixWave: React.FC<{
  w: number
  h: number
  color: string
  level: number
  seed?: number
  label?: string
  cols?: number
  rows?: number
  speed?: number
}> = ({ w, h, color, level, seed = 1, label, cols = 38, rows = 9, speed = 1 }) => {
  const frame = useCurrentFrame()
  const padX = 24
  const padY = 18
  const innerW = w - padX * 2
  const innerH = h - padY * 2
  const dx = innerW / cols
  const dy = innerH / rows
  const dotR = Math.min(dx, dy) * 0.34
  const mid = (rows - 1) / 2

  return (
    <div
      style={{
        width: w,
        height: h,
        borderRadius: h / 2,
        background: 'linear-gradient(180deg, rgba(20,22,26,0.96), rgba(11,12,15,0.98))',
        border: `1px solid ${level > 0.25 ? `${color}55` : 'rgba(255,255,255,0.08)'}`,
        boxShadow: `0 24px 60px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.06)${level > 0.25 ? `, 0 0 42px ${color}24` : ''}`,
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <svg width={innerW} height={innerH} viewBox={`0 0 ${innerW} ${innerH}`}>
        {Array.from({ length: cols }, (_, c) => {
          const nx = c / (cols - 1)
          const env = Math.sin(nx * Math.PI) ** 0.7
          const wave =
            Math.abs(
              Math.sin(c * 0.38 + frame * 0.11 * speed + seed) * 0.55 +
                Math.sin(c * 0.19 - frame * 0.07 * speed + seed * 3) * 0.45
            ) *
            env *
            level
          const ampRows = wave * (rows / 2)
          return Array.from({ length: rows }, (_, r) => {
            const dist = Math.abs(r - mid)
            const lit = dist <= ampRows + 0.15
            const brightness = lit ? Math.max(0.28, 1 - dist / (rows / 2 + 0.5)) : 0.08
            const fill = lit && level > 0.18 ? color : '#ffffff'
            return (
              <circle
                key={`${c}-${r}`}
                cx={c * dx + dx / 2}
                cy={r * dy + dy / 2}
                r={dotR}
                fill={fill}
                opacity={lit ? brightness * (0.25 + 0.75 * Math.min(1, level + 0.15)) : 0.08}
              />
            )
          })
        })}
      </svg>
      {label && (
        <div
          style={{
            position: 'absolute',
            left: 26,
            top: -13,
            background: '#0b0d10',
            padding: '2px 10px',
            borderRadius: 99,
            border: `1px solid ${level > 0.25 ? `${color}66` : 'rgba(255,255,255,0.12)'}`,
            fontFamily: MONO,
            fontSize: 13,
            fontWeight: 700,
            letterSpacing: 1.5,
            color: level > 0.25 ? color : 'rgba(255,255,255,0.38)',
          }}
        >
          {label}
        </div>
      )}
    </div>
  )
}

// Tactile floating badge (e.g. "● BUFFER 2:00", "5K SHERIFF ACE", "100% FREE & LOCAL").
export const StatusBadge: React.FC<{
  text: string
  at?: number
  dot?: string
  style?: React.CSSProperties
}> = ({ text, at = 0, dot = M.teal, style }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const s = spring({ frame: frame - at, fps, config: { damping: 16, stiffness: 170 } })
  if (frame < at) return null
  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 18px',
        borderRadius: 999,
        background: 'rgba(15,17,21,0.88)',
        border: '1px solid rgba(255,255,255,0.12)',
        boxShadow: '0 16px 40px rgba(0,0,0,0.45)',
        backdropFilter: 'blur(12px)',
        fontFamily: MONO,
        fontSize: 18,
        fontWeight: 600,
        letterSpacing: 1.2,
        color: M.ink,
        transform: `translateY(${(1 - s) * 14}px) scale(${0.92 + 0.08 * s})`,
        opacity: s,
        ...style,
      }}
    >
      <span
        style={{
          width: 9,
          height: 9,
          borderRadius: '50%',
          background: dot,
          boxShadow: `0 0 12px ${dot}`,
        }}
      />
      {text}
    </div>
  )
}

// Playful floating Discord #clips message card (Kit-style grounded humor).
export type ChatMsg = {
  user: string
  color: string
  text: string
  time: string
  badge?: string
  at: number
}

export const SquadChatStack: React.FC<{
  messages: ChatMsg[]
  w?: number
  style?: React.CSSProperties
}> = ({ messages, w = 440, style }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  return (
    <div style={{ width: w, display: 'flex', flexDirection: 'column', gap: 12, fontFamily: UI_FONT, ...style }}>
      {messages.map((m, idx) => {
        if (frame < m.at) return null
        const s = spring({ frame: frame - m.at, fps, config: { damping: 16, stiffness: 185 } })
        return (
          <div
            key={idx}
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 12,
              padding: '13px 16px',
              borderRadius: 14,
              background: 'rgba(22,24,29,0.95)',
              border: '1px solid rgba(255,255,255,0.09)',
              boxShadow: '0 18px 44px rgba(0,0,0,0.52)',
              transform: `translateX(${(1 - s) * 34}px) scale(${0.95 + 0.05 * s})`,
              opacity: s,
            }}
          >
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: '50%',
                background: `${m.color}26`,
                border: `1.5px solid ${m.color}`,
                color: m.color,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 800,
                fontSize: 15,
                flexShrink: 0,
              }}
            >
              {m.user[0].toUpperCase()}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 700, fontSize: 15, color: m.color }}>{m.user}</span>
                {m.badge && (
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '2px 7px',
                      borderRadius: 5,
                      background: `${M.teal}22`,
                      color: M.teal,
                      fontFamily: MONO,
                    }}
                  >
                    {m.badge}
                  </span>
                )}
                <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.38)', marginLeft: 'auto' }}>{m.time}</span>
              </div>
              <div style={{ marginTop: 4, fontSize: 16, color: 'rgba(245,247,247,0.92)', lineHeight: 1.32 }}>{m.text}</div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

// Anomaly/OpenCode-inspired wide spaced-out title slam (e.g. "C L I P V A U L T").
export const SpacedBanner: React.FC<{
  text: string
  sub?: string
  at?: number
  out?: number
  size?: number
  accent?: string
}> = ({ text, sub, at = 0, out, size = 86, accent = M.teal }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const inS = spring({ frame: frame - at, fps, config: { damping: 18, stiffness: 160 } })
  const outO = out !== undefined ? interpolate(frame, [out, out + 12], [1, 0], CL) : 1
  const tracking = interpolate(inS, [0, 1], [0.55, 0.28])
  if (frame < at || outO <= 0) return null
  return (
    <div style={{ textAlign: 'center', opacity: inS * outO, transform: `scale(${0.92 + 0.08 * inS})` }}>
      <div
        style={{
          fontFamily: SANS,
          fontWeight: 800,
          fontSize: size,
          letterSpacing: `${tracking}em`,
          textIndent: `${tracking}em`,
          color: M.ink,
          textTransform: 'uppercase',
          textShadow: `0 0 40px ${accent}33`,
        }}
      >
        {text}
      </div>
      {sub && (
        <div
          style={{
            marginTop: 18,
            fontFamily: MONO,
            fontSize: Math.round(size * 0.28),
            letterSpacing: '0.16em',
            textTransform: 'uppercase',
            color: accent,
            opacity: tw(frame, [at + 10, at + 24], [0, 1]),
          }}
        >
          {sub}
        </div>
      )}
    </div>
  )
}

// Crisp lower-third subtitle pill for spoken / vocal variants (keeps video clear even if muted).
export const SubtitlePill: React.FC<{
  cues: { from: number; to: number; text: string; accent?: string }[]
  bottom?: number
}> = ({ cues, bottom = 52 }) => {
  const frame = useCurrentFrame()
  const active = cues.find(c => frame >= c.from && frame <= c.to)
  if (!active) return null
  const o = interpolate(frame, [active.from, active.from + 6, active.to - 6, active.to], [0, 1, 1, 0], CL)
  const y = interpolate(frame, [active.from, active.from + 10], [10, 0], CL)
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
        opacity: o,
        transform: `translateY(${y}px)`,
      }}
    >
      <div
        style={{
          maxWidth: 1180,
          padding: '13px 26px',
          borderRadius: 999,
          background: 'rgba(10,12,15,0.84)',
          border: `1px solid ${active.accent ?? 'rgba(255,255,255,0.14)'}`,
          boxShadow: '0 18px 46px rgba(0,0,0,0.55)',
          fontFamily: SANS,
          fontSize: 27,
          fontWeight: 600,
          color: M.ink,
          letterSpacing: -0.3,
        }}
      >
        {active.text}
      </div>
    </div>
  )
}

// Live Discord-style voice channel pill: highlights whichever friend is currently speaking!
export type VoiceTurn = {
  speaker: string
  color: string
  from: number
  to: number
  line: string
}

export const DiscordVoicePill: React.FC<{
  turns: VoiceTurn[]
  position?: 'top-right' | 'center' | 'bottom-left'
}> = ({ turns, position = 'top-right' }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const active =
    turns.find(t => frame >= t.from && frame <= t.to) ??
    turns.find(t => frame >= t.from - 6 && frame <= t.to + 18)
  if (!active) return null
  const talking = frame >= active.from && frame <= active.to
  const s = spring({ frame: frame - (active.from - 6), fps, config: { damping: 16, stiffness: 180 } })
  const out = interpolate(frame, [active.to + 4, active.to + 18], [1, 0], CL)
  const pulse = talking ? 0.65 + 0.35 * Math.sin(frame * 0.45) : 0.15

  const posStyle: React.CSSProperties =
    position === 'center'
      ? { left: '50%', top: '50%', transform: `translate(-50%, -50%) scale(${0.92 + 0.08 * s})` }
      : position === 'bottom-left'
        ? { left: 56, bottom: 56, transform: `translateY(${(1 - s) * 20}px)` }
        : { right: 56, top: 44, transform: `translateY(${(1 - s) * -16}px)` }

  return (
    <div
      style={{
        position: 'absolute',
        zIndex: 40,
        opacity: s * out,
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        padding: '14px 22px',
        borderRadius: 18,
        background: 'rgba(18,20,25,0.94)',
        border: `1px solid ${talking ? 'rgba(34,197,94,0.55)' : 'rgba(255,255,255,0.1)'}`,
        boxShadow: `0 24px 60px rgba(0,0,0,0.6)${talking ? ', 0 0 36px rgba(34,197,94,0.18)' : ''}`,
        fontFamily: UI_FONT,
        maxWidth: 680,
        ...posStyle,
      }}
    >
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: '50%',
          background: `${active.color}28`,
          border: `2.5px solid ${talking ? '#22c55e' : active.color}`,
          boxShadow: talking ? `0 0 ${16 * pulse}px rgba(34,197,94,0.8)` : 'none',
          color: active.color,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontWeight: 800,
          fontSize: 18,
          flexShrink: 0,
        }}
      >
        {active.speaker[0].toUpperCase()}
      </div>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: active.color }}>{active.speaker}</span>
          <span style={{ fontFamily: MONO, fontSize: 11, color: '#22c55e', letterSpacing: 1 }}>● VOICE</span>
        </div>
        <div style={{ marginTop: 3, fontSize: 20, fontWeight: 600, color: M.ink, lineHeight: 1.28 }}>{active.line}</div>
      </div>
    </div>
  )
}

// Discord "Your files are too powerful" upload-limit card for the b3 10MB gag!
export const DiscordLimitCard: React.FC<{ at?: number }> = ({ at = 4 }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const s = spring({ frame: frame - at, fps, config: { damping: 14, stiffness: 165 } })
  const shake = frame >= at + 8 && frame <= at + 26 ? Math.sin(frame * 2.2) * 8 * (1 - (frame - at - 8) / 18) : 0
  return (
    <div
      style={{
        width: 680,
        padding: '32px 36px',
        borderRadius: 20,
        background: 'rgba(26,28,34,0.97)',
        border: '1px solid rgba(239,68,68,0.45)',
        boxShadow: '0 40px 100px rgba(0,0,0,0.7), 0 0 60px rgba(239,68,68,0.16)',
        fontFamily: UI_FONT,
        color: M.ink,
        transform: `translateX(${shake}px) scale(${0.88 + 0.12 * s})`,
        opacity: s,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <div style={{ width: 48, height: 48, borderRadius: 12, background: 'rgba(239,68,68,0.16)', border: '1px solid rgba(239,68,68,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 26, color: '#f87171', fontWeight: 800 }}>!</div>
        <div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#fca5a5' }}>Your file is too large to send</div>
          <div style={{ fontSize: 16, color: 'rgba(255,255,255,0.6)', marginTop: 2 }}>Max file size is 10 MB — your clip is 215.3 MB</div>
        </div>
      </div>
      <div style={{ marginTop: 22, padding: '14px 18px', borderRadius: 12, background: 'rgba(0,0,0,0.35)', border: '1px solid rgba(255,255,255,0.07)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontFamily: MONO, fontSize: 15 }}>
        <span style={{ color: 'rgba(255,255,255,0.8)' }}>2026-11-30_22-38-22_VALORANT.mp4</span>
        <span style={{ color: '#f87171', fontWeight: 700 }}>215.3 MB ✕</span>
      </div>
    </div>
  )
}

