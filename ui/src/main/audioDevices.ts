interface AudioDevice {
  id: string
  name: string
  type: string
  is_default?: boolean
}

// One backend call lists inputs and outputs together. Share it even when both
// requests arrive before the process exits. The next scan must see hot-plugged devices.
export function audioDeviceReader(enumerate: () => Promise<string>) {
  let pending: Promise<AudioDevice[]> | undefined

  async function read() {
    if (pending) return pending
    pending = enumerate()
      .then(stdout => {
        const devices: unknown = JSON.parse(stdout)
        if (!Array.isArray(devices)) throw new Error('Invalid audio device list')
        return devices
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }

  return async (type: 'output' | 'input') => (await read()).filter(device => device?.type === type)
}
