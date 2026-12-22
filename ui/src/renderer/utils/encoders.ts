import type { GpuVendor, VideoEncoder } from '../types/electron'

interface EncoderChoice {
  value: VideoEncoder
  label: string
  description: string
}

const HARDWARE: Array<EncoderChoice & { vendor: GpuVendor }> = [
  {
    vendor: 'nvidia',
    value: 'nvenc',
    label: 'NVENC (GPU)',
    description: 'Prefers the NVIDIA video encoder. Lowest CPU use.',
  },
  {
    vendor: 'amd',
    value: 'amf',
    label: 'AMD (GPU)',
    description: 'Prefers the AMD video encoder. Lowest CPU use.',
  },
  {
    vendor: 'intel',
    value: 'qsv',
    label: 'Quick Sync (GPU)',
    description: 'Prefers the Intel video encoder. Lowest CPU use.',
  },
]

/** Encoders worth offering on this PC. A saved choice stays visible even if its GPU is gone. */
export function encoderChoices(vendors: GpuVendor[], saved: VideoEncoder): EncoderChoice[] {
  return [
    {
      value: 'auto',
      label: 'Auto (Recommended)',
      description: "Uses your graphics card's video encoder, or the CPU if it has none.",
    },
    ...HARDWARE.filter(({ vendor, value }) => vendors.includes(vendor) || value === saved),
    {
      value: 'x264',
      label: 'x264 (CPU)',
      description: 'Uses much more CPU and leaves the graphics card encoder free.',
    },
  ]
}
