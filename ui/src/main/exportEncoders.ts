// Which FFmpeg encoders an export tries, and with what settings. No Electron or
// FFmpeg here, so every vendor's path can be tested on any PC.

export type ExportCodec = 'h264' | 'av1'
export type GpuVendor = 'nvidia' | 'amd' | 'intel'

export interface ExportEncoder {
  name: string // FFmpeg encoder name
  codec: ExportCodec
  vendor: GpuVendor | 'cpu'
}

const PCI_VENDORS: Record<number, GpuVendor> = { 0x10de: 'nvidia', 0x1002: 'amd', 0x8086: 'intel' }
const HARDWARE: Record<GpuVendor, { suffix: string; setting: string }> = {
  nvidia: { suffix: 'nvenc', setting: 'nvenc' },
  amd: { suffix: 'amf', setting: 'amf' },
  intel: { suffix: 'qsv', setting: 'qsv' },
}
const VENDORS = Object.keys(HARDWARE) as GpuVendor[]

export const gpuVendorsFromInfo = (info: unknown): GpuVendor[] => {
  const devices = (info as { gpuDevice?: Array<{ vendorId?: number }> } | null)?.gpuDevice
  const found = Array.isArray(devices) ? devices.map(d => PCI_VENDORS[d.vendorId ?? 0]) : []
  return VENDORS.filter(vendor => found.includes(vendor))
}

/**
 * Encoders to try, best first. It always ends in software, so a codec choice cannot dead-end.
 * @param vendors GPUs in this PC; empty means unknown, so every vendor is tried
 * @param recorderEncoder the saved recording encoder; x264 there keeps H.264 exports on the CPU
 */
export const exportEncoderChain = (
  codec: ExportCodec,
  vendors: GpuVendor[],
  recorderEncoder: string
): ExportEncoder[] => {
  const present = vendors.length > 0 ? vendors : VENDORS
  const ordered = [
    ...present.filter(vendor => HARDWARE[vendor].setting === recorderEncoder),
    ...present.filter(vendor => HARDWARE[vendor].setting !== recorderEncoder),
  ]
  const hardware = (wanted: ExportCodec): ExportEncoder[] =>
    ordered.map(vendor => ({
      name: `${wanted}_${HARDWARE[vendor].suffix}`,
      codec: wanted,
      vendor,
    }))

  return [
    ...(codec === 'av1' ? hardware('av1') : []),
    ...(codec === 'av1' ? [{ name: 'libsvtav1', codec: 'av1', vendor: 'cpu' } as const] : []),
    ...(recorderEncoder === 'x264' ? [] : hardware('h264')),
    { name: 'libx264', codec: 'h264', vendor: 'cpu' },
  ]
}

/** Threads for the parts of an export that run on the CPU: half the PC, and never more than four. */
export const exportThreads = (cpuCount: number): number =>
  Math.min(4, Math.max(1, Math.floor(cpuCount / 2)))

/** FFmpeg output options. A null bitrate means constant quality, used when no size is requested. */
export const exportEncoderOptions = (
  encoder: ExportEncoder,
  bitrateKbps: number | null,
  threads: number
): string[] => {
  const target = (peakRatio: number): string[] =>
    bitrateKbps === null
      ? []
      : [
          '-b:v',
          `${bitrateKbps}k`,
          '-maxrate',
          `${Math.floor(bitrateKbps * peakRatio)}k`,
          '-bufsize',
          `${bitrateKbps * 2}k`,
        ]
  const tag = encoder.codec === 'av1' ? ['-tag:v', 'av01'] : []

  switch (encoder.vendor) {
    case 'nvidia':
      return [
        ...['-preset', 'p3', '-tune', 'hq'],
        ...(bitrateKbps === null ? ['-rc', 'constqp', '-qp', '23'] : ['-rc', 'vbr', ...target(1)]),
        ...['-pix_fmt', 'yuv420p'],
        ...tag,
      ]
    case 'amd':
      return [
        ...['-usage', 'transcoding', '-quality', 'balanced'],
        ...(bitrateKbps === null
          ? ['-rc', 'cqp', '-qp_i', '23', '-qp_p', '23', '-qp_b', '23']
          : ['-rc', 'vbr_peak', ...target(1.15)]),
        ...['-pix_fmt', 'nv12'],
        ...tag,
      ]
    case 'intel':
      // Equal average and peak rates would switch Quick Sync to CBR, which pads quiet scenes.
      return [
        ...['-preset', 'medium'],
        ...(bitrateKbps === null ? ['-q:v', '23'] : target(1.15)),
        ...['-pix_fmt', 'nv12'],
        ...tag,
      ]
    default:
      if (encoder.name === 'libsvtav1') {
        return [
          // lp is a level, not a thread count; 3 uses about as much CPU as four x264 threads
          ...['-preset', '10', '-svtav1-params', `lp=${Math.max(1, threads - 1)}`],
          ...(bitrateKbps === null ? ['-crf', '30'] : ['-b:v', `${bitrateKbps}k`]),
          ...['-pix_fmt', 'yuv420p'],
          ...tag,
        ]
      }
      return [
        ...(bitrateKbps === null ? ['-crf', '18'] : target(1.15)),
        ...['-preset', 'veryfast', '-threads', String(threads), '-pix_fmt', 'yuv420p'],
      ]
  }
}

// Remember a successful CPU fallback for subsequent samples of this encoder only.
// A different encoder may accept the GPU path. Stream copies have no decoder.
export function createExportRunner<T extends { encoder: ExportEncoder | null }>(
  run: (pass: T, gpuDecode: boolean) => Promise<void>,
  beforeRetry: (error: unknown) => Promise<void>
) {
  const cpuDecode = new Set<string>()
  return async (pass: T): Promise<void> => {
    const name = pass.encoder?.name
    if (!name || cpuDecode.has(name)) return run(pass, false)
    try {
      await run(pass, true)
    } catch (error) {
      await beforeRetry(error)
      await run(pass, false)
      cpuDecode.add(name)
    }
  }
}
