// Recorded MP4s keep their index at the end of the file. Chromium cannot seek there over the
// clipvault:// protocol and refuses to play them, so clips are played straight from disk.
export const clipVideoUrl = (path: string, version?: string | number): string => {
  const [root, ...folders] = path.replace(/\\/g, '/').split('/')
  const encoded = [root, ...folders.map(encodeURIComponent)].join('/')
  const url = encoded.startsWith('//') ? `file:${encoded}` : `file:///${encoded}`
  return version === undefined ? url : `${url}?v=${encodeURIComponent(version)}`
}

/**
 * Runs `tick` for every video frame that is shown, until the returned function is called.
 * Following the monitor instead would redraw the window 144 times a second for a 60 fps clip.
 * `needsPrecision` asks for the very next monitor refresh, for when a whole video frame is too late.
 */
export const followVideoFrames = (
  video: HTMLVideoElement,
  tick: () => void,
  needsPrecision: () => boolean
): (() => void) => {
  let stopped = false
  let refresh = 0
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const cancel = () => {
    cancelAnimationFrame(refresh)
    video.cancelVideoFrameCallback(frame)
    clearTimeout(timer)
  }
  const run = () => {
    cancel()
    if (stopped) return
    tick()
    schedule()
  }
  const schedule = () => {
    if (needsPrecision()) {
      refresh = requestAnimationFrame(run)
      return
    }
    frame = video.requestVideoFrameCallback(run)
    // Clips with very few frames, or a decoder that hiccups, must not stop the clock.
    timer = setTimeout(run, 100)
  }

  schedule()
  return () => {
    stopped = true
    cancel()
  }
}

// Pausing alone keeps Chromium's decoder (and its Windows file handle) alive.
export const releaseVideo = (video: HTMLVideoElement): void => {
  video.pause()
  video.removeAttribute('src')
  video.load()
}

// The editor plays the separate audio tracks independently. Native fullscreen
// controls must never enable the MP4's own audio alongside that mix.
export const silenceVideo = (video: HTMLVideoElement): void => {
  video.defaultMuted = true
  if (!video.muted) video.muted = true
  if (video.volume !== 0) video.volume = 0
}
