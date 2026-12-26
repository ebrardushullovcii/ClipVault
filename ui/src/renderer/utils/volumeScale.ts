// Track volume sliders put 100% in the middle and boost up to 500% at the end:
// the left half covers 0-100%, the right half 100-500% (75% of the bar is 300%).
export const MAX_TRACK_GAIN = 5

const clamp = (value: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min

// Pulls the thumb onto 100% when it lands this close to the middle of the bar.
const UNITY_SNAP = 0.01

export function sliderToGain(position: number): number {
  const p = clamp(position, 0, 1)
  if (Math.abs(p - 0.5) <= UNITY_SNAP) return 1
  const gain = p <= 0.5 ? p * 2 : 1 + (p - 0.5) * 2 * (MAX_TRACK_GAIN - 1)
  return Math.round(gain * 100) / 100
}

export function gainToSlider(gain: number): number {
  const g = clamp(gain, 0, MAX_TRACK_GAIN)
  return g <= 1 ? g / 2 : 0.5 + (g - 1) / (2 * (MAX_TRACK_GAIN - 1))
}

export const formatGainPercent = (gain: number) =>
  `${Math.round(clamp(gain, 0, MAX_TRACK_GAIN) * 100)}%`
