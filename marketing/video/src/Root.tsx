import React from 'react'
import { Composition } from 'remotion'
import { Hero, HERO_FRAMES } from './videos/Hero'
import { Tour, TOUR_FRAMES } from './videos/Tour'
import { LibraryFeature, LIBRARY_FRAMES, TrimExport, TRIM_FRAMES } from './videos/Features'
import { FPS, STAGE } from './theme'
import type { Layout } from './data'
import { LaunchFilm, LAUNCH_FRAMES } from './motion/LaunchFilm'
import { LaunchRiffs, MASHUP_FRAMES, RIFF_FRAMES, RiffId } from './motion/LaunchRiffs'
import {
  FINAL_HERO_FRAMES,
  FINAL_PERSONAL_FRAMES,
  FINAL_TOUR_FRAMES,
  FINAL_TRIM_FRAMES,
  FinalHero,
  FinalPersonalFilm,
  FinalTour,
  FinalTrim,
} from './motion/FinalSuite'
import { Exploded, EXPLODED_FRAMES } from './motion/Exploded'
import { Vertical, VERTICAL_FRAMES } from './motion/Vertical'
import { Bento, BENTO_FRAMES } from './motion/Bento'
import type { VariantId } from './audio/AudioTrack'

const LAYOUTS: Layout[] = ['wide', 'compact']
const VARIANTS: VariantId[] = ['v1-beat', 'v2-narrated', 'v3-vocal', 'v4-tactile', 'v5-hype']
const RIFFS: RiffId[] = [
  'a1-seethat-punchy',
  'a2-clipthat-funk',
  'a3-gotthat-dark',
  'a4-recording-chill',
  'a5-v3intro-pure',
  'b1-two-friends',
  'b2-mic-mute-gag',
  'b3-discord-10mb-gag',
  'b4-cold-open-rewind',
  'b5-anticheat-paranoia',
]

const LEGACY_VIDEOS = [
  { id: 'hero', component: Hero, frames: HERO_FRAMES, poster: 165 },
  { id: 'tour', component: Tour, frames: TOUR_FRAMES, poster: 640 },
  { id: 'trim-export', component: TrimExport, frames: TRIM_FRAMES, poster: 200 },
  { id: 'library', component: LibraryFeature, frames: LIBRARY_FRAMES, poster: 150 },
]

export const Root: React.FC = () => (
  <>
    {/* Combined Mashup: B1 ("Did anyone clip that?" / "Yeah. I got it.") + B3 (Discord 10 MB Wall -> "Check Discord.") */}
    <Composition
      id="riff-final-mashup"
      component={LaunchRiffs}
      durationInFrames={MASHUP_FRAMES}
      fps={60}
      width={1920}
      height={1080}
      defaultProps={{ riff: 'final-mashup' as RiffId, posterFrame: 2140 }}
    />
    {/* Final 60 fps Production Suite matching riff-final-mashup */}
    <Composition
      id="final-personal-film"
      component={FinalPersonalFilm}
      durationInFrames={FINAL_PERSONAL_FRAMES}
      fps={60}
      width={1920}
      height={1080}
      defaultProps={{ posterFrame: 120 }}
    />
    <Composition
      id="final-tour"
      component={FinalTour}
      durationInFrames={FINAL_TOUR_FRAMES}
      fps={60}
      width={1920}
      height={1080}
      defaultProps={{ posterFrame: 120 }}
    />
    <Composition
      id="final-hero"
      component={FinalHero}
      durationInFrames={FINAL_HERO_FRAMES}
      fps={60}
      width={1920}
      height={1080}
      defaultProps={{ posterFrame: 420 }}
    />
    <Composition
      id="final-trim"
      component={FinalTrim}
      durationInFrames={FINAL_TRIM_FRAMES}
      fps={60}
      width={1920}
      height={1080}
      defaultProps={{ posterFrame: 340 }}
    />

    {/* 10 New Natural-Voice & Out-of-the-Box Launch Riffs (60 fps, 1920x1080, zero singing!) */}
    {RIFFS.map(riff => (
      <Composition
        key={`riff-${riff}`}
        id={`riff-${riff}`}
        component={LaunchRiffs}
        durationInFrames={RIFF_FRAMES}
        fps={60}
        width={1920}
        height={1080}
        defaultProps={{ riff, posterFrame: 2040 }}
      />
    ))}

    {/* 5 creative variants of the 4 core videos (wide, 1920x1080, with full audio!) */}
    {VARIANTS.map(variant => (
      <Composition
        key={`launch-${variant}`}
        id={`launch-${variant}`}
        component={LaunchFilm}
        durationInFrames={LAUNCH_FRAMES}
        fps={60}
        width={1920}
        height={1080}
        defaultProps={{ variant, posterFrame: 2040 }}
      />
    ))}
    {VARIANTS.map(variant => (
      <Composition
        key={`hero-${variant}`}
        id={`hero-${variant}`}
        component={Hero}
        durationInFrames={HERO_FRAMES}
        fps={FPS}
        width={STAGE.width}
        height={STAGE.height}
        defaultProps={{ layout: 'wide' as Layout, variant, posterFrame: 165 }}
      />
    ))}
    {VARIANTS.map(variant => (
      <Composition
        key={`trim-${variant}`}
        id={`trim-${variant}`}
        component={TrimExport}
        durationInFrames={TRIM_FRAMES}
        fps={FPS}
        width={STAGE.width}
        height={STAGE.height}
        defaultProps={{ layout: 'wide' as Layout, variant, posterFrame: 200 }}
      />
    ))}
    {VARIANTS.map(variant => (
      <Composition
        key={`tour-${variant}`}
        id={`tour-${variant}`}
        component={Tour}
        durationInFrames={TOUR_FRAMES}
        fps={FPS}
        width={STAGE.width}
        height={STAGE.height}
        defaultProps={{ layout: 'wide' as Layout, variant, posterFrame: 640 }}
      />
    ))}

    {/* Standard composition IDs (default to v1-beat) */}
    {LEGACY_VIDEOS.flatMap(v =>
      LAYOUTS.map(layout => (
        <Composition
          key={`${v.id}-${layout}`}
          id={`${v.id}-${layout}`}
          component={v.component}
          durationInFrames={v.frames}
          fps={FPS}
          width={STAGE.width}
          height={STAGE.height}
          defaultProps={{ layout, posterFrame: v.poster }}
        />
      ))
    )}
    <Composition id="launch-film" component={LaunchFilm} durationInFrames={LAUNCH_FRAMES} fps={60} width={1920} height={1080} defaultProps={{ variant: 'v1-beat' as VariantId, posterFrame: 2040 }} />
    <Composition id="exploded" component={Exploded} durationInFrames={EXPLODED_FRAMES} fps={60} width={1920} height={1080} defaultProps={{ posterFrame: 300 }} />
    <Composition id="vertical" component={Vertical} durationInFrames={VERTICAL_FRAMES} fps={60} width={1080} height={1920} defaultProps={{ posterFrame: 230 }} />
    <Composition id="bento-wide" component={Bento} durationInFrames={BENTO_FRAMES} fps={60} width={1920} height={1080} defaultProps={{ square: false, posterFrame: 200 }} />
    <Composition id="bento-square" component={Bento} durationInFrames={BENTO_FRAMES} fps={60} width={1080} height={1080} defaultProps={{ square: true, posterFrame: 200 }} />
  </>
)
