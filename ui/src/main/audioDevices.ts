interface AudioDevice {
  id: string
  name: string
  type: string
  is_default?: boolean
}

// One backend call lists inputs and outputs together. Share it even when both
// requests arrive before the process exits, but allow a retry on failure.
export function audioDeviceReader(enumerate: () => Promise<string>) {
  let pending: Promise<AudioDevice[]> | undefined
  let cache: { devices: AudioDevice[]; expires: number } | undefined

  async function read() {
    if (cache && Date.now() < cache.expires) return cache.devices
    if (pending) return pending
    pending = enumerate()
      .then(stdout => {
        const devices: unknown = JSON.parse(stdout)
        if (!Array.isArray(devices)) throw new Error('Invalid audio device list')
        cache = { devices, expires: Date.now() + 2000 }
        return cache.devices
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }

  return async (type: 'output' | 'input') => (await read()).filter(device => device?.type === type)
}
