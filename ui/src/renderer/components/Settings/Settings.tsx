import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  Save,
  RotateCcw,
  FolderOpen,
  Video,
  Mic,
  Keyboard,
  Info,
  Monitor,
  HardDrive,
  Power,
  AlertCircle,
  CheckCircle,
} from 'lucide-react'
import type {
  AppSettings,
  AudioAppsDiscoveryResult,
  AudioDeviceInfo,
  MonitorInfo,
  CaptureWindowInfo,
  GpuVendor,
} from '../../types/electron'
import { PerAppAudioSection } from './PerAppAudioSection'
import { hotkeyFromEvent } from '../../utils/hotkey'
import { encoderChoices } from '../../utils/encoders'
import {
  getQualityPresetId,
  qualityPresetIds,
  qualityPresets,
  type QualityPresetId,
} from '../../constants/videoQuality'

interface SettingsProps {
  onClose: () => void
  onSettingsSaved?: (settings: AppSettings) => void
}

type OpenDialogResult = {
  canceled: boolean
  filePaths: string[]
}

// All resolution presets (will be filtered by monitor resolution)
const allResolutionPresets = [
  { label: '720p', width: 1280, height: 720, fps: 30 },
  { label: '1080p', width: 1920, height: 1080, fps: 60 },
  { label: '1440p', width: 2560, height: 1440, fps: 60 },
  { label: '4K', width: 3840, height: 2160, fps: 30 },
]

// FPS options
const fpsOptions = [30, 60, 120, 144]

// Calculate estimated file size
const calculateEstimatedSize = (
  durationSeconds: number,
  width: number,
  height: number,
  fps: number,
  qualityPreset: QualityPresetId,
  audioBitrateKbps: number,
  audioTrackCount: number
): { typical: string; range: string } => {
  const preset = qualityPresets[qualityPreset]

  // Base bitrate for 1080p60
  let videoBitrateMbps = preset.videoBitrateMbps

  // Adjust for resolution (pixel count ratio vs 1080p)
  const pixelCount = width * height
  const pixelRatio = pixelCount / (1920 * 1080)
  videoBitrateMbps *= pixelRatio

  // Adjust for frame rate (linear scaling roughly)
  const fpsRatio = fps / 60
  videoBitrateMbps *= fpsRatio

  // Each enabled source is stored as its own AAC track.
  const audioBitrateMbps = (audioBitrateKbps * audioTrackCount) / 1000

  // Total bitrate
  const totalBitrateMbps = videoBitrateMbps + audioBitrateMbps

  // The library reports binary MB (MiB), so use the same unit here.
  const sizeMB = (totalBitrateMbps * 1_000_000 * durationSeconds) / 8 / (1024 * 1024)

  const formatSize = (valueMB: number): string => {
    if (valueMB >= 1024) return `${(valueMB / 1024).toFixed(2)} GB`
    if (valueMB >= 1) return `${Math.round(valueMB)} MB`
    return `${Math.round(valueMB * 1024)} KB`
  }

  return {
    typical: formatSize(sizeMB),
    range: `${formatSize(sizeMB * 0.7)}–${formatSize(sizeMB * 1.35)}`,
  }
}

// Format duration
const formatDuration = (seconds: number): string => {
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  if (remainingSeconds === 0) {
    return `${minutes} min`
  }
  return `${minutes}m ${remainingSeconds}s`
}

// Hotkey Input Component
interface HotkeyInputProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
}

const HotkeyInput: React.FC<HotkeyInputProps> = ({
  value,
  onChange,
  placeholder = 'Click to set hotkey',
}) => {
  const [isRecording, setIsRecording] = useState(false)
  const inputRef = useRef<HTMLDivElement>(null)

  const formatHotkey = (hotkey: string): string => {
    if (!hotkey) return ''
    return hotkey
      .replace(/Control/g, 'Ctrl')
      .replace(/Command/g, 'Cmd')
      .replace(/Option/g, 'Alt')
      .replace(/Shift/g, '⇧')
      .replace(/Alt/g, 'Alt')
      .replace(/Meta/g, 'Win')
      .replace(/\+/g, ' + ')
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isRecording) return

    e.preventDefault()
    e.stopPropagation()

    const hotkey = hotkeyFromEvent(e)
    if (!hotkey) return
    onChange(hotkey)
    setIsRecording(false)
  }

  const handleClick = () => {
    setIsRecording(true)
  }

  const handleBlur = () => {
    setIsRecording(false)
  }

  const clearHotkey = () => {
    onChange('')
    setIsRecording(false)
  }

  return (
    <div className="flex items-center gap-2">
      <div
        ref={inputRef}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        tabIndex={0}
        className={`flex-1 cursor-pointer rounded-lg border px-4 py-2 text-sm font-medium transition-all ${
          isRecording
            ? 'border-accent-primary bg-accent-primary/10 text-accent-primary ring-2 ring-accent-primary/50'
            : 'border-border bg-background-tertiary text-text-primary hover:border-accent-primary/50'
        }`}
      >
        {isRecording ? (
          <span className="animate-pulse">Press keys...</span>
        ) : value ? (
          <span className="flex items-center gap-2">
            {formatHotkey(value)
              .split(' + ')
              .map((part, i, arr) => (
                <span key={i} className="flex items-center gap-2">
                  <kbd className="rounded bg-background-secondary px-2 py-0.5 text-xs">{part}</kbd>
                  {i < arr.length - 1 && <span className="text-text-muted">+</span>}
                </span>
              ))}
          </span>
        ) : (
          <span className="text-text-muted">{placeholder}</span>
        )}
      </div>
      {value && (
        <button
          onClick={clearHotkey}
          className="rounded-lg border border-border bg-background-tertiary px-3 py-2 text-sm text-text-secondary transition-colors hover:border-error hover:text-error"
        >
          Clear
        </button>
      )}
    </div>
  )
}

export const Settings: React.FC<SettingsProps> = ({ onClose, onSettingsSaved }) => {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [originalSettings, setOriginalSettings] = useState<AppSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isSettingStartup, setIsSettingStartup] = useState(false)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [cleanedExportsCount, setCleanedExportsCount] = useState(0)
  const [monitors, setMonitors] = useState<MonitorInfo[]>([])
  const [gpuVendors, setGpuVendors] = useState<GpuVendor[]>([])
  const [captureWindows, setCaptureWindows] = useState<CaptureWindowInfo[]>([])
  const [windowsLoading, setWindowsLoading] = useState(false)
  const [windowsError, setWindowsError] = useState<string | null>(null)
  const [audioOutputDevices, setAudioOutputDevices] = useState<AudioDeviceInfo[]>([])
  const [audioInputDevices, setAudioInputDevices] = useState<AudioDeviceInfo[]>([])
  const [audioAppsDiscovery, setAudioAppsDiscovery] = useState<AudioAppsDiscoveryResult | null>(
    null
  )
  const [audioAppsLoading, setAudioAppsLoading] = useState(false)

  // Load settings, monitors, and audio devices on mount.
  // Discover windows and installed apps when their controls are first used.
  useEffect(() => {
    void loadSettings()
    void loadMonitors()
    void loadGpuVendors()
    void loadAudioDevices()
  }, [])

  const cloneSettings = (value: AppSettings): AppSettings =>
    JSON.parse(JSON.stringify(value)) as AppSettings

  const isOpenDialogResult = (value: unknown): value is OpenDialogResult => {
    if (!value || typeof value !== 'object') return false
    const record = value as { canceled?: unknown; filePaths?: unknown }
    return typeof record.canceled === 'boolean' && Array.isArray(record.filePaths)
  }

  const loadSettings = async () => {
    try {
      setLoading(true)
      setError(null)
      const data = await window.electronAPI.getSettings()
      setSettings(data)
      setOriginalSettings(cloneSettings(data))
    } catch (err) {
      setError('Failed to load settings')
      console.error('Error loading settings:', err)
    } finally {
      setLoading(false)
    }
  }

  const loadGpuVendors = async () => {
    try {
      setGpuVendors(await window.electronAPI.getGpuVendors())
    } catch (err) {
      console.error('Error detecting GPUs:', err)
    }
  }

  const loadMonitors = async () => {
    try {
      const monitorList = await window.electronAPI.getMonitors()
      setMonitors(monitorList)
    } catch (err) {
      console.error('Error loading monitors:', err)
    }
  }

  const loadAudioDevices = async () => {
    try {
      // Get audio devices from backend (returns WASAPI device IDs that OBS can use)
      const [outputs, inputs] = await Promise.all([
        window.electronAPI.getAudioDevices('output'),
        window.electronAPI.getAudioDevices('input'),
      ])
      setAudioOutputDevices(outputs)
      setAudioInputDevices(inputs)
    } catch (err) {
      console.error('Error loading audio devices:', err)
    }
  }

  const loadAudioApps = useCallback(async () => {
    if (!window.electronAPI?.getAudioApps) return
    setAudioAppsLoading(true)
    try {
      const result = await window.electronAPI.getAudioApps()
      setAudioAppsDiscovery(result)
    } catch (err) {
      console.error('Error discovering audio apps:', err)
    } finally {
      setAudioAppsLoading(false)
    }
  }, [])

  const loadCaptureWindows = useCallback(async () => {
    setWindowsLoading(true)
    setWindowsError(null)
    try {
      setCaptureWindows(await window.electronAPI.getCaptureWindows())
    } catch {
      setWindowsError('Could not list windows. Try Refresh after opening your game or app.')
    } finally {
      setWindowsLoading(false)
    }
  }, [])

  const captureTarget = settings?.video.capture_target
  const captureMode = settings?.audio.capture_mode
  // Track mode transitions separately from result/loading state. An empty list
  // or failed discovery should leave the Refresh button in control.
  const lastTarget = useRef<string>()
  const lastMode = useRef<string>()
  useEffect(() => {
    if (
      lastTarget.current !== captureTarget &&
      captureTarget === 'window' &&
      !windowsLoading &&
      !captureWindows.length
    ) {
      void loadCaptureWindows()
    }
    lastTarget.current = captureTarget
  }, [captureTarget, captureWindows.length, windowsLoading, loadCaptureWindows])

  useEffect(() => {
    if (
      lastMode.current !== captureMode &&
      captureMode === 'per_app' &&
      !audioAppsDiscovery &&
      !audioAppsLoading
    ) {
      void loadAudioApps()
    }
    lastMode.current = captureMode
  }, [captureMode, audioAppsDiscovery, audioAppsLoading, loadAudioApps])

  const handleSave = async () => {
    if (!settings) return
    if (settings.video.capture_target === 'window' && !settings.video.capture_window) {
      setError('Choose a game or app window before saving.')
      return
    }

    if (
      settings.audio.capture_mode === 'per_app' &&
      originalSettings?.audio.capture_mode !== 'per_app' &&
      !audioAppsDiscovery?.loopbackSupported
    ) {
      setError(
        audioAppsLoading
          ? 'Wait for the audio scan to finish.'
          : 'Per-app audio is unavailable. Choose Classic or scan again.'
      )
      return
    }

    try {
      setSaving(true)
      setError(null)
      const result = await window.electronAPI.saveSettings(settings)

      if (!result.success) {
        setSaveSuccess(false)
        setError(result.error || 'Failed to save settings')
        return
      }

      setOriginalSettings(cloneSettings(settings))
      onSettingsSaved?.(cloneSettings(settings))
      const restartSucceeded = result.restartRequired === false || result.restarted !== false
      setSaveSuccess(restartSucceeded)
      setCleanedExportsCount(restartSucceeded ? (result.cleanedExports ?? 0) : 0)

      if (!restartSucceeded) {
        setError(
          'Settings saved, but the backend restart failed. Restart it manually to apply changes.'
        )
        return
      }

      // Show restart message
      if (result.restarted) {
        setTimeout(() => {
          setError(null)
        }, 3000)
      }

      setTimeout(() => {
        setSaveSuccess(false)
        setCleanedExportsCount(0)
      }, 3000)
    } catch (err) {
      setError('Failed to save settings')
      console.error('Error saving settings:', err)
    } finally {
      setSaving(false)
    }
  }

  const handleReset = () => {
    if (originalSettings) {
      setSettings(cloneSettings(originalSettings))
    }
  }

  const updateVideoSetting = useCallback((key: keyof AppSettings['video'], value: unknown) => {
    setSettings(prev => {
      if (!prev) return null
      return {
        ...prev,
        video: {
          ...prev.video,
          [key]: value,
        },
      }
    })
  }, [])

  const updateAudioSetting = useCallback((key: keyof AppSettings['audio'], value: unknown) => {
    setSettings(prev => {
      if (!prev) return null
      return {
        ...prev,
        audio: {
          ...prev.audio,
          [key]: value,
        },
      }
    })
  }, [])

  const updateGamesSetting = useCallback((nextGames: NonNullable<AppSettings['games']>) => {
    setSettings(prev => {
      if (!prev) return null
      return {
        ...prev,
        games: nextGames,
      }
    })
  }, [])

  const updateExportSetting = useCallback(
    (key: keyof NonNullable<AppSettings['export']>, value: unknown) => {
      setSettings(prev => {
        if (!prev) return null
        return {
          ...prev,
          export: {
            codec: prev.export?.codec ?? 'av1',
            target_size_mb: prev.export?.target_size_mb ?? 10,
            fps: prev.export?.fps ?? 'original',
            resolution: prev.export?.resolution ?? 'original',
            auto_delete_enabled: prev.export?.auto_delete_enabled ?? false,
            auto_delete_days: prev.export?.auto_delete_days ?? 7,
            [key]: value,
          },
        }
      })
    },
    []
  )

  const applyQualityPreset = (preset: QualityPresetId) => {
    const { quality } = qualityPresets[preset]
    updateVideoSetting('quality', quality)
  }

  const applyResolutionPreset = (preset: (typeof allResolutionPresets)[0]) => {
    updateVideoSetting('width', preset.width)
    updateVideoSetting('height', preset.height)
    updateVideoSetting('fps', preset.fps)
  }

  // Get available resolution presets based on selected monitor
  const getAvailableResolutionPresets = () => {
    if (!settings || settings.video.capture_target !== 'monitor' || monitors.length === 0)
      return allResolutionPresets

    const selectedMonitor = monitors.find(m => m.id === selectedMonitorId) || monitors[0]
    if (!selectedMonitor) return allResolutionPresets

    // Filter presets that fit within the monitor's resolution
    return allResolutionPresets.filter(
      preset => preset.width <= selectedMonitor.width && preset.height <= selectedMonitor.height
    )
  }

  // Get current quality preset name
  const getCurrentQualityPreset = (): QualityPresetId => {
    if (!settings) return 'balanced'
    return getQualityPresetId(settings.video.quality)
  }

  // Displays are renumbered when one is unplugged, so remember the device as well.
  const selectMonitor = useCallback((monitor: MonitorInfo) => {
    setSettings(prev =>
      prev
        ? {
            ...prev,
            video: { ...prev.video, monitor: monitor.id, monitor_id: monitor.device_id ?? '' },
          }
        : null
    )
  }, [])
  const selectedMonitorId =
    monitors.find(m => m.device_id && m.device_id === settings?.video.monitor_id)?.id ??
    settings?.video.monitor

  // Calculate estimated file size
  const estimatedSize = useMemo(() => {
    if (!settings) return { typical: '0 MB', range: '0 MB' }
    const enabledPerAppCount =
      settings.audio.capture_mode === 'per_app'
        ? (settings.audio.per_app_tracks ?? []).filter(t => t.enabled).length
        : 0
    const audioTrackCount =
      Number(settings.audio.system_audio_enabled || settings.audio.capture_mode === 'per_app') +
      Number(settings.audio.microphone_enabled) +
      enabledPerAppCount
    return calculateEstimatedSize(
      settings.buffer_seconds,
      settings.video.width,
      settings.video.height,
      settings.video.fps,
      getCurrentQualityPreset(),
      settings.audio.bitrate,
      audioTrackCount
    )
  }, [settings])

  const hasChanges = JSON.stringify(settings) !== JSON.stringify(originalSettings)

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-text-secondary">Loading settings...</div>
      </div>
    )
  }

  if (!settings) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-error">Failed to load settings</div>
      </div>
    )
  }

  const availablePresets = getAvailableResolutionPresets()
  const currentPreset = getCurrentQualityPreset()

  const encoders = encoderChoices(gpuVendors, settings.video.encoder)
  // AQ is an NVENC setting; AMD and Intel recording ignores it
  const usesNvenc =
    settings.video.encoder === 'nvenc' ||
    (settings.video.encoder === 'auto' &&
      (gpuVendors.length === 0 || gpuVendors.includes('nvidia')))

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="window-titlebar flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border bg-background-secondary px-6">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="shrink-0 text-xl font-semibold text-text-primary">Settings</h1>
          <span
            className="truncate text-sm text-text-muted"
            title="Recording changes restart the replay buffer when saved"
          >
            Recording changes restart the replay buffer when saved
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {saveSuccess && !hasChanges && (
            <span
              role="status"
              className="flex items-center gap-1.5 text-sm font-medium text-success"
            >
              <CheckCircle className="h-4 w-4" />
              {cleanedExportsCount > 0
                ? `Settings saved · Removed ${cleanedExportsCount} expired ${cleanedExportsCount === 1 ? 'export' : 'exports'}`
                : 'Settings saved'}
            </span>
          )}
          {hasChanges && (
            <span className="flex items-center gap-2 text-sm font-medium text-warning">
              <span className="h-2 w-2 rounded-full bg-warning" />
              Unsaved changes
            </span>
          )}
          <button
            onClick={handleReset}
            disabled={!hasChanges || saving || isSettingStartup}
            className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-background-tertiary disabled:opacity-50"
          >
            <RotateCcw className="h-4 w-4" />
            Reset
          </button>
          <button
            onClick={handleSave}
            disabled={!hasChanges || saving || isSettingStartup}
            className="flex items-center gap-2 rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-background-primary transition-colors hover:bg-accent-hover disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
          <button
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-background-tertiary"
          >
            Close
          </button>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div className="shrink-0 pl-6 pr-8 pt-4">
          <div
            role="alert"
            className="mx-auto flex max-w-4xl items-start gap-2.5 rounded-lg border border-error/40 bg-error/10 px-4 py-3 text-sm text-error"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {error}
          </div>
        </div>
      )}

      {/* Settings Content */}
      <div className="flex-1 overflow-y-auto bg-background-primary p-6">
        <div className="mx-auto max-w-4xl space-y-8">
          {/* Video & Capture Settings */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Video className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Video & Capture</h2>
            </div>

            <div className="space-y-6">
              <div>
                <label
                  htmlFor="capture-target"
                  className="mb-2 block text-sm font-medium text-text-secondary"
                >
                  Record
                </label>
                <select
                  id="capture-target"
                  value={settings.video.capture_target}
                  onChange={event => updateVideoSetting('capture_target', event.target.value)}
                  className="w-full rounded-lg border border-border bg-background-tertiary p-3 text-text-primary"
                >
                  <option value="monitor">Monitor</option>
                  <option value="game">Games automatically (Experimental)</option>
                  <option value="hybrid">Monitor + automatic games (Experimental)</option>
                  <option value="window">Choose an app window (Manual)</option>
                </select>
              </div>
              {settings.video.capture_target === 'game' && (
                <p className="text-xs text-text-muted">
                  Automatically records supported games, including League of Legends and VALORANT.
                  Keeps the game selected when you alt-tab. Waits while the game is minimized or no
                  game is open; desktop and browser windows are never selected automatically.
                  Changing or closing games starts a fresh buffer. All PC sound and your microphone
                  stay on separate tracks. Use windowed or borderless mode. For an unrecognized game
                  or another app, choose a window manually.
                </p>
              )}
              {settings.video.capture_target === 'hybrid' && (
                <p className="text-xs text-text-muted">
                  Records the selected monitor until a supported game opens, then follows the game
                  even when you alt-tab. Returns to the monitor when the game closes, is minimized,
                  or cannot be captured. Recording continues without a gap when it switches. Clips
                  can include your desktop. All PC sound and your microphone stay on separate
                  tracks. Use windowed or borderless games.
                </p>
              )}
              {settings.video.capture_target === 'window' && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label
                      htmlFor="capture-window"
                      className="text-sm font-medium text-text-secondary"
                    >
                      Window to record
                    </label>
                    <button
                      type="button"
                      onClick={loadCaptureWindows}
                      disabled={windowsLoading}
                      className="text-sm text-accent-primary disabled:opacity-50"
                    >
                      {windowsLoading ? 'Refreshing...' : 'Refresh windows'}
                    </button>
                  </div>
                  <select
                    id="capture-window"
                    value={settings.video.capture_window}
                    onChange={event => updateVideoSetting('capture_window', event.target.value)}
                    aria-describedby="capture-window-help"
                    className="w-full rounded-lg border border-border bg-background-tertiary p-3 text-text-primary"
                  >
                    <option value="">Choose an open game or app...</option>
                    {settings.video.capture_window &&
                      !captureWindows.some(item => item.id === settings.video.capture_window) && (
                        <option value={settings.video.capture_window}>
                          {settings.video.capture_window
                            .split(':')[0]
                            .replace(/#3A/g, ':')
                            .replace(/#22/g, '#')}{' '}
                          (not open)
                        </option>
                      )}
                    {captureWindows.map(item => (
                      <option key={item.id} value={item.id}>
                        {item.title} — {item.executable}
                        {item.minimized ? ' (minimized)' : ''}
                      </option>
                    ))}
                  </select>
                  {windowsError && (
                    <p role="alert" className="mt-2 text-sm text-red-400">
                      {windowsError}
                    </p>
                  )}
                  <p id="capture-window-help" className="mt-2 text-xs text-text-muted">
                    Records only the selected window using Windows Graphics Capture. All PC sound
                    and your microphone stay on separate tracks. Use windowed or borderless mode for
                    games. Minimize or close the window to pause the buffer; restore it before
                    saving a clip. After reopening an app with a different title, select it again.
                    Protected content and some exclusive fullscreen games may not capture; use
                    Monitor if needed.
                  </p>
                </div>
              )}
              {/* Monitor Selection */}
              {['monitor', 'hybrid'].includes(settings.video.capture_target) &&
                monitors.length > 0 && (
                  <div>
                    <label className="mb-3 block text-sm font-medium text-text-secondary">
                      Capture Monitor
                    </label>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {monitors.map(monitor => (
                        <button
                          key={monitor.id}
                          onClick={() => selectMonitor(monitor)}
                          className={`flex items-center gap-3 rounded-lg border p-4 text-left transition-all ${
                            selectedMonitorId === monitor.id
                              ? 'border-accent-primary bg-accent-primary/10'
                              : 'border-border bg-background-tertiary hover:border-accent-primary/50'
                          }`}
                        >
                          <Monitor
                            className={`h-5 w-5 ${selectedMonitorId === monitor.id ? 'text-accent-primary' : 'text-text-muted'}`}
                          />
                          <div>
                            <div
                              className={`text-sm font-medium ${selectedMonitorId === monitor.id ? 'text-accent-primary' : 'text-text-primary'}`}
                            >
                              {monitor.name} {monitor.primary && '(Primary)'}
                            </div>
                            <div className="text-xs text-text-muted">
                              {monitor.width}x{monitor.height}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

              {/* Capture Method */}
              <div>
                {['monitor', 'hybrid'].includes(settings.video.capture_target) && (
                  <>
                    <label className="mb-2 block text-sm font-medium text-text-secondary">
                      Capture Method
                    </label>
                    <div className="flex flex-wrap gap-3">
                      {(
                        [
                          ['dxgi', 'DXGI (Recommended)'],
                          ['wgc', 'Windows Graphics Capture'],
                          ['auto', 'Auto'],
                        ] as const
                      ).map(([method, label]) => (
                        <button
                          key={method}
                          onClick={() => updateVideoSetting('capture_method', method)}
                          className={`rounded-lg border px-4 py-2 text-sm transition-colors ${
                            settings.video.capture_method === method
                              ? 'border-accent-primary bg-accent-primary/10 text-accent-primary'
                              : 'border-border bg-background-tertiary text-text-secondary hover:border-accent-primary/50'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-text-muted">
                      Uses the selected method first. If it cannot produce video at startup,
                      ClipVault tries the other monitor method automatically.
                    </p>
                  </>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.video.capture_cursor}
                  onClick={() =>
                    updateVideoSetting('capture_cursor', !settings.video.capture_cursor)
                  }
                  className="mt-3 flex w-full items-center justify-between rounded-lg border border-border bg-background-tertiary px-4 py-3 text-left"
                >
                  <span>
                    <span className="block text-sm font-medium text-text-primary">
                      Capture mouse cursor
                    </span>
                    <span className="mt-1 block text-xs text-text-muted">
                      Disable if full-monitor capture makes a high-polling-rate mouse look choppy.
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={`relative ml-4 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                      settings.video.capture_cursor ? 'bg-accent-primary' : 'bg-accent-disabled'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                        settings.video.capture_cursor ? 'translate-x-[22px]' : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>
              </div>

              {/* Resolution & FPS */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {/* Resolution Presets */}
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Resolution
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {availablePresets.map(preset => {
                      const isActive =
                        settings.video.width === preset.width &&
                        settings.video.height === preset.height
                      return (
                        <button
                          key={preset.label}
                          onClick={() => applyResolutionPreset(preset)}
                          className={`rounded-lg border px-3 py-2 text-sm font-medium transition-all ${
                            isActive
                              ? 'border-accent-primary bg-accent-primary/10 text-accent-primary'
                              : 'border-border bg-background-tertiary text-text-secondary hover:border-accent-primary/50'
                          }`}
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                  </div>
                  <p className="mt-2 text-xs text-text-muted">
                    Higher resolutions use more GPU, RAM, and storage.
                  </p>
                  {monitors.length > 0 && availablePresets.length < allResolutionPresets.length && (
                    <p className="mt-2 text-xs text-warning">
                      Some options hidden - exceed monitor resolution
                    </p>
                  )}
                </div>

                {/* FPS Selection */}
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Frame Rate (FPS)
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {fpsOptions.map(fps => (
                      <button
                        key={fps}
                        onClick={() => updateVideoSetting('fps', fps)}
                        className={`rounded-lg border px-3 py-2 text-sm font-medium transition-all ${
                          settings.video.fps === fps
                            ? 'border-accent-primary bg-accent-primary/10 text-accent-primary'
                            : 'border-border bg-background-tertiary text-text-secondary hover:border-accent-primary/50'
                        }`}
                      >
                        {fps}
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-text-muted">
                    Higher frame rates use more GPU, RAM, and storage.
                  </p>
                </div>
              </div>

              {/* Quality Presets */}
              <div>
                <label className="mb-3 block text-sm font-medium text-text-secondary">
                  Quality Preset
                </label>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                  {qualityPresetIds.map(preset => {
                    const isActive = currentPreset === preset
                    return (
                      <button
                        key={preset}
                        onClick={() => applyQualityPreset(preset)}
                        className={`rounded-lg border p-3 text-left transition-all ${
                          isActive
                            ? 'border-accent-primary bg-accent-primary/10'
                            : 'border-border bg-background-tertiary hover:border-accent-primary/50'
                        }`}
                      >
                        <div
                          className={`text-sm font-medium ${isActive ? 'text-accent-primary' : 'text-text-primary'}`}
                        >
                          {qualityPresets[preset].label}
                        </div>
                        <div className="mt-1 text-xs leading-tight text-text-muted">
                          {qualityPresets[preset].description}
                        </div>
                      </button>
                    )
                  })}
                </div>
                <p className="mt-2 text-xs text-text-muted">
                  Quality mainly changes rolling-buffer RAM and saved file size. It has much less
                  effect on CPU or GPU use than resolution and frame rate.
                </p>
              </div>

              {/* Buffer Duration - Moved to Video section */}
              <div className="rounded-lg border border-border bg-background-tertiary p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <label className="block text-sm font-medium text-text-secondary">
                      Buffer Duration
                    </label>
                    <p className="mt-1 text-xs text-text-muted">
                      Longer buffers use more RAM and allow longer saved clips. They do not increase
                      per-frame CPU or GPU work.
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <input
                      type="number"
                      min="30"
                      max="300"
                      step="30"
                      value={settings.buffer_seconds}
                      onChange={e =>
                        setSettings(prev =>
                          prev
                            ? { ...prev, buffer_seconds: parseInt(e.target.value, 10) || 120 }
                            : null
                        )
                      }
                      className="w-20 rounded-lg border border-border bg-background-secondary px-3 py-2 text-center text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                    />
                    <span className="w-16 text-sm text-text-muted">
                      {formatDuration(settings.buffer_seconds)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Encoder Selection */}
              <div>
                <label className="mb-2 block text-sm font-medium text-text-secondary">
                  Encoder
                </label>
                <div
                  className={`grid grid-cols-1 gap-3 ${encoders.length === 4 ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}
                >
                  {encoders.map(({ value: encoder, label, description }) => (
                    <button
                      key={encoder}
                      onClick={() => updateVideoSetting('encoder', encoder)}
                      className={`flex flex-col rounded-lg border p-3 text-left text-sm font-medium transition-all ${
                        settings.video.encoder === encoder
                          ? 'border-accent-primary bg-accent-primary/10 text-accent-primary'
                          : 'border-border bg-background-tertiary text-text-primary hover:border-accent-primary/50'
                      }`}
                    >
                      <span className="block">{label}</span>
                      <span className="mt-1 block text-xs font-normal text-text-muted">
                        {description}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {settings.video.encoder !== 'x264' && (
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Recording Codec
                  </label>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {(
                      [
                        [
                          'h264',
                          'H.264 · Most compatible',
                          'Plays on the widest range of devices and editors.',
                        ],
                        [
                          'av1',
                          'AV1 · Smaller files',
                          'Needs an NVIDIA RTX 40, AMD RX 7000, Intel Arc or newer GPU. Uses H.264 if AV1 cannot start.',
                        ],
                      ] as const
                    ).map(([codec, label, description]) => (
                      <button
                        key={codec}
                        aria-pressed={settings.video.codec === codec}
                        onClick={() => updateVideoSetting('codec', codec)}
                        className={`rounded-lg border p-3 text-left transition-colors ${
                          settings.video.codec === codec
                            ? 'border-accent-primary bg-accent-primary/10'
                            : 'border-border bg-background-tertiary hover:border-accent-primary/50'
                        }`}
                      >
                        <div
                          className={`text-sm font-medium ${
                            settings.video.codec === codec
                              ? 'text-accent-primary'
                              : 'text-text-primary'
                          }`}
                        >
                          {label}
                        </div>
                        <div className="mt-1 text-xs text-text-muted">{description}</div>
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-text-muted">
                    Applies to new recordings only. Both audio tracks stay separate. AV1 can use
                    less disk space and replay-buffer RAM, but playback may use more CPU. Export as
                    H.264 when sharing with a device or editor that does not support AV1.
                  </p>
                  {usesNvenc && (
                    <label className="mt-4 flex cursor-pointer items-start gap-3">
                      <input
                        type="checkbox"
                        checked={settings.video.adaptive_quantization}
                        onChange={event =>
                          updateVideoSetting('adaptive_quantization', event.target.checked)
                        }
                        className="mt-1 accent-accent-primary"
                      />
                      <span>
                        <span className="block text-sm font-medium text-text-secondary">
                          Adaptive Quantization (AQ)
                        </span>
                        <span className="mt-1 block text-xs text-text-muted">
                          Adjusts compression across the image to improve perceived quality. Turn
                          off to try reducing GPU work; image quality and file size may change.
                          Resolution, frame rate, and audio are unchanged.
                        </span>
                      </span>
                    </label>
                  )}
                </div>
              )}

              {settings.video.encoder === 'x264' && (
                <p className="text-xs text-text-muted">
                  CPU recording uses H.264. AV1 and compression effort apply when recording with the
                  graphics card.
                </p>
              )}

              {settings.video.encoder !== 'x264' && (
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    GPU Compression Effort
                  </label>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    {(
                      [
                        [
                          'p1',
                          'P1 · Lightest',
                          'Least GPU encoder work; compression is less efficient.',
                        ],
                        [
                          'p2',
                          'P2 · Low',
                          'Low GPU encoder work and a middle ground for compression.',
                        ],
                        [
                          'p3',
                          'P3 · Balanced',
                          'More GPU encoder work for better compression. Recommended.',
                        ],
                      ] as const
                    ).map(([preset, label, description]) => (
                      <button
                        key={preset}
                        onClick={() => updateVideoSetting('nvenc_preset', preset)}
                        className={`rounded-lg border p-3 text-left transition-colors ${
                          settings.video.nvenc_preset === preset
                            ? 'border-accent-primary bg-accent-primary/10'
                            : 'border-border bg-background-tertiary hover:border-accent-primary/50'
                        }`}
                      >
                        <div
                          className={`text-sm font-medium ${
                            settings.video.nvenc_preset === preset
                              ? 'text-accent-primary'
                              : 'text-text-primary'
                          }`}
                        >
                          {label}
                        </div>
                        <div className="mt-1 text-xs text-text-muted">{description}</div>
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-text-muted">
                    This changes how hard the GPU video encoder works, not the selected image
                    quality. P1 leaves the most encoder capacity for another recorder or stream. P3
                    compresses more efficiently. CPU use stays low either way; RAM and file size may
                    change slightly.
                  </p>
                </div>
              )}

              {/* File Size Estimation */}
              <div className="rounded-lg border border-accent-primary/30 bg-accent-primary/5 p-4">
                <div className="flex items-center gap-3">
                  <HardDrive className="h-5 w-5 text-accent-primary" />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-text-primary">
                      {settings.video.codec === 'av1' && settings.video.encoder !== 'x264'
                        ? 'H.264 Reference Size per Clip'
                        : 'Typical File Size per Clip'}
                    </div>
                    <div className="mt-1 text-xs text-text-muted">
                      Based on {formatDuration(settings.buffer_seconds)} @ {settings.video.width}x
                      {settings.video.height} with {qualityPresets[currentPreset].label} quality
                    </div>
                    <div className="mt-0.5 text-xs italic text-text-muted">
                      Typical range: {estimatedSize.range}. Fast motion and fine detail use more
                      space.
                      {settings.video.codec === 'av1' &&
                        settings.video.encoder !== 'x264' &&
                        ' AV1 usually uses less space; savings depend on the scene.'}
                    </div>
                    <div className="mt-0.5 text-xs text-text-muted">
                      The rolling video buffer uses roughly this much RAM, plus normal app and OBS
                      overhead.
                    </div>
                  </div>
                  <div className="text-lg font-semibold text-accent-primary">
                    ≈{estimatedSize.typical}
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Output Settings */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <FolderOpen className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Output</h2>
            </div>

            <div>
              <label className="mb-2 block text-sm font-medium text-text-secondary">
                Clips Folder
              </label>
              <div className="flex items-center gap-2">
                <div className="flex-1 rounded-lg border border-border bg-background-tertiary px-4 py-2 text-sm text-text-primary">
                  {settings.output_path}
                </div>
                <button
                  onClick={async () => {
                    try {
                      const result: unknown = await window.electronAPI.dialog.openFolder()
                      if (!isOpenDialogResult(result)) {
                        return
                      }
                      const { canceled, filePaths } = result
                      if (!canceled && filePaths.length > 0) {
                        setSettings(prev => (prev ? { ...prev, output_path: filePaths[0] } : null))
                      }
                    } catch (error) {
                      console.error('Failed to open folder picker:', error)
                    }
                  }}
                  className="flex items-center gap-2 rounded-lg border border-border bg-background-tertiary px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:border-accent-primary hover:text-accent-primary"
                >
                  <FolderOpen className="h-4 w-4" />
                  Browse...
                </button>
              </div>
              <p className="mt-1 text-xs text-text-muted">
                Where clips are saved when you press {settings.hotkey.save_clip}
              </p>
            </div>
          </section>

          {/* Audio Settings */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Mic className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Audio</h2>
            </div>

            <div className="space-y-4">
              <PerAppAudioSection
                settings={settings}
                discovery={audioAppsDiscovery}
                discoveryLoading={audioAppsLoading}
                onRefreshDiscovery={() => void loadAudioApps()}
                onUpdateAudio={updateAudioSetting}
                onUpdateGames={updateGamesSetting}
              />

              <div className="flex items-center justify-between rounded-lg border border-border bg-background-tertiary p-4">
                <div>
                  <div className="font-medium text-text-primary">
                    {settings.audio.capture_mode === 'per_app'
                      ? 'System Audio (Backup · Track 1)'
                      : 'System Audio'}
                  </div>
                  <div className="text-sm text-text-muted">
                    {settings.audio.capture_mode === 'per_app'
                      ? 'Always recorded in the background as a muted-by-default safety backup'
                      : 'Record desktop/game audio'}
                  </div>
                </div>
                <label className="relative inline-flex cursor-pointer items-center">
                  <input
                    type="checkbox"
                    checked={
                      settings.audio.capture_mode === 'per_app'
                        ? true
                        : settings.audio.system_audio_enabled
                    }
                    disabled={settings.audio.capture_mode === 'per_app'}
                    onChange={e => updateAudioSetting('system_audio_enabled', e.target.checked)}
                    className="peer sr-only"
                  />
                  <div className="relative h-6 w-11 rounded-full bg-accent-disabled after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all peer-checked:bg-accent-primary peer-checked:after:left-[22px] peer-focus:outline-none peer-disabled:opacity-60" />
                </label>
              </div>

              {(settings.audio.system_audio_enabled || settings.audio.capture_mode === 'per_app') &&
                audioOutputDevices.length > 0 && (
                  <div>
                    <label className="mb-2 block text-sm font-medium text-text-secondary">
                      System Audio Device
                    </label>
                    <select
                      value={settings.audio.system_audio_device_id || 'default'}
                      onChange={e => updateAudioSetting('system_audio_device_id', e.target.value)}
                      className="w-full rounded-lg border border-border bg-background-tertiary px-4 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                    >
                      <option value="default">Default Device (follows system setting)</option>
                      {audioOutputDevices.map(device => (
                        <option key={device.id} value={device.id}>
                          {device.name}
                          {device.is_default ? ' (Current Default)' : ''}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-text-muted">
                      {settings.audio.system_audio_device_id === 'default' ||
                      !settings.audio.system_audio_device_id
                        ? 'Will automatically switch when you change your Windows default device'
                        : 'Using a specific device - will not follow system changes'}
                    </p>
                  </div>
                )}

              <div className="flex items-center justify-between rounded-lg border border-border bg-background-tertiary p-4">
                <div>
                  <div className="font-medium text-text-primary">Microphone</div>
                  <div className="text-sm text-text-muted">Record microphone input</div>
                </div>
                <label className="relative inline-flex cursor-pointer items-center">
                  <input
                    type="checkbox"
                    checked={settings.audio.microphone_enabled}
                    onChange={e => updateAudioSetting('microphone_enabled', e.target.checked)}
                    className="peer sr-only"
                  />
                  <div className="relative h-6 w-11 rounded-full bg-accent-disabled after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all peer-checked:bg-accent-primary peer-checked:after:left-[22px] peer-focus:outline-none" />
                </label>
              </div>

              {settings.audio.microphone_enabled && audioInputDevices.length > 0 && (
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Microphone Device
                  </label>
                  <select
                    value={settings.audio.microphone_device_id || 'default'}
                    onChange={e => updateAudioSetting('microphone_device_id', e.target.value)}
                    className="w-full rounded-lg border border-border bg-background-tertiary px-4 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                  >
                    <option value="default">Default Device (follows system setting)</option>
                    {audioInputDevices.map(device => (
                      <option key={device.id} value={device.id}>
                        {device.name}
                        {device.is_default ? ' (Current Default)' : ''}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-text-muted">
                    {settings.audio.microphone_device_id === 'default' ||
                    !settings.audio.microphone_device_id
                      ? 'Will automatically switch when you change your Windows default device'
                      : 'Using a specific device - will not follow system changes'}
                  </p>
                </div>
              )}

              <div>
                <label className="mb-2 block text-sm font-medium text-text-secondary">
                  Audio Bitrate: {settings.audio.bitrate} kbps
                </label>
                <input
                  type="range"
                  min="96"
                  max="320"
                  step="32"
                  value={settings.audio.bitrate}
                  onChange={e => updateAudioSetting('bitrate', parseInt(e.target.value, 10))}
                  className="w-full accent-accent-primary"
                />
                <div className="mt-1 flex justify-between text-xs text-text-muted">
                  <span>96 kbps (compact)</span>
                  <span>320 kbps (high quality)</span>
                </div>
              </div>
            </div>
          </section>

          {/* Editor Settings */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Video className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Editor</h2>
            </div>

            <div>
              <label className="mb-2 block text-sm font-medium text-text-secondary">
                Skip Duration (seconds)
              </label>
              <input
                type="number"
                min="1"
                max="60"
                value={settings.editor?.skip_seconds ?? 5}
                onChange={e =>
                  setSettings(prev =>
                    prev
                      ? {
                          ...prev,
                          editor: {
                            ...(prev.editor || {}),
                            skip_seconds: parseInt(e.target.value, 10) || 5,
                          },
                        }
                      : null
                  )
                }
                className="w-full rounded-lg border border-border bg-background-tertiary px-4 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
              />
              <p className="mt-1 text-xs text-text-muted">
                How many seconds to skip when using the skip buttons in the editor
              </p>
            </div>
          </section>

          {/* Export Defaults */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <HardDrive className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Export Defaults</h2>
            </div>

            <p className="mb-5 text-sm text-text-muted">
              These choices are preselected whenever you open the editor or export several clips.
              You can still change them for an individual export.
            </p>

            <div className="space-y-5">
              <div>
                <label className="mb-2 block text-sm font-medium text-text-secondary">
                  Compression
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      [
                        'av1',
                        'AV1 · Better quality per MB',
                        'Recommended for Discord. Takes longer on graphics cards without AV1 encoding.',
                      ],
                      [
                        'h264',
                        'H.264 · Most compatible',
                        'Works on more devices, but usually looks softer at the same file size.',
                      ],
                    ] as const
                  ).map(([codec, label, description]) => {
                    const isActive = (settings.export?.codec ?? 'av1') === codec
                    return (
                      <button
                        key={codec}
                        type="button"
                        onClick={() => updateExportSetting('codec', codec)}
                        className={`rounded-lg border p-4 text-left transition-all ${
                          isActive
                            ? 'border-accent-primary bg-accent-primary/10'
                            : 'border-border bg-background-tertiary hover:border-accent-primary/50'
                        }`}
                      >
                        <div
                          className={`text-sm font-medium ${isActive ? 'text-accent-primary' : 'text-text-primary'}`}
                        >
                          {label}
                        </div>
                        <div className="mt-1 text-xs text-text-muted">{description}</div>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    File size target
                  </label>
                  <select
                    value={String(settings.export?.target_size_mb ?? 10)}
                    onChange={e =>
                      updateExportSetting(
                        'target_size_mb',
                        e.target.value === 'original' ? 'original' : Number(e.target.value)
                      )
                    }
                    className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                  >
                    <option value="10">Up to 10 MB</option>
                    <option value="50">Up to 50 MB</option>
                    <option value="100">Up to 100 MB</option>
                    <option value="original">Keep original</option>
                  </select>
                  <p className="mt-1 text-xs text-text-muted">
                    Smaller limits use more compression. Keep original is fastest but can be large.
                  </p>
                </div>

                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Frame rate
                  </label>
                  <select
                    value={String(settings.export?.fps ?? 'original')}
                    onChange={e =>
                      updateExportSetting(
                        'fps',
                        e.target.value === 'original' ? 'original' : Number(e.target.value)
                      )
                    }
                    className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                  >
                    <option value="original">Keep original</option>
                    {[30, 60, 120, 144].map(fps => (
                      <option key={fps} value={fps}>
                        {fps} FPS
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-text-muted">
                    Lower FPS reduces encoder work and leaves more bits for each frame.
                  </p>
                </div>

                <div>
                  <label className="mb-2 block text-sm font-medium text-text-secondary">
                    Resolution
                  </label>
                  <select
                    value={settings.export?.resolution ?? 'original'}
                    onChange={e => updateExportSetting('resolution', e.target.value)}
                    className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none"
                  >
                    <option value="original">Keep original</option>
                    <option value="1280x720">720p</option>
                    <option value="1920x1080">1080p</option>
                    <option value="2560x1440">1440p</option>
                    <option value="3840x2160">4K</option>
                  </select>
                  <p className="mt-1 text-xs text-text-muted">
                    Lower resolution reduces GPU work and improves quality at a tight size limit.
                  </p>
                </div>
              </div>

              <div className="border-t border-border pt-5">
                <button
                  type="button"
                  role="switch"
                  aria-label="Auto-delete exported clips"
                  aria-checked={settings.export?.auto_delete_enabled === true}
                  onClick={() =>
                    updateExportSetting(
                      'auto_delete_enabled',
                      settings.export?.auto_delete_enabled !== true
                    )
                  }
                  className="flex w-full items-center justify-between rounded-lg border border-border bg-background-tertiary px-4 py-3 text-left"
                >
                  <span>
                    <span className="block text-sm font-medium text-text-primary">
                      Auto-delete exported clips
                    </span>
                    <span className="mt-1 block text-xs text-text-muted">
                      Automatically remove older shared exports from the exported-clips folder,
                      including ones saved previously. Full recordings are never deleted.
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={`relative ml-4 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                      settings.export?.auto_delete_enabled === true
                        ? 'bg-accent-primary'
                        : 'bg-accent-disabled'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                        settings.export?.auto_delete_enabled === true
                          ? 'translate-x-[22px]'
                          : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>

                {settings.export?.auto_delete_enabled === true && (
                  <div className="mt-3 rounded-lg border border-border bg-background-tertiary p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <label
                          htmlFor="export-auto-delete-days"
                          className="block text-sm font-medium text-text-secondary"
                        >
                          Delete exported clips older than
                        </label>
                        <p className="mt-1 text-xs text-text-muted">
                          Applies when you save settings, on startup, and while ClipVault is open.
                        </p>
                      </div>
                      <select
                        id="export-auto-delete-days"
                        value={String(settings.export?.auto_delete_days ?? 7)}
                        onChange={e =>
                          updateExportSetting('auto_delete_days', Number(e.target.value))
                        }
                        className="rounded-lg border border-border bg-background-secondary px-3 py-2 text-sm text-text-primary focus:border-accent-primary focus:outline-none sm:w-44"
                      >
                        {![1, 3, 7, 14, 30, 60, 90].includes(
                          settings.export?.auto_delete_days ?? 7
                        ) && (
                          <option value={String(settings.export?.auto_delete_days ?? 7)}>
                            {settings.export?.auto_delete_days} days
                          </option>
                        )}
                        <option value="1">1 day</option>
                        <option value="3">3 days</option>
                        <option value="7">7 days (Default)</option>
                        <option value="14">14 days</option>
                        <option value="30">30 days</option>
                        <option value="60">60 days</option>
                        <option value="90">90 days</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Hotkey Settings */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Keyboard className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Hotkey</h2>
            </div>

            <div>
              <label className="mb-2 block text-sm font-medium text-text-secondary">
                Save Clip Hotkey
              </label>
              <HotkeyInput
                value={settings.hotkey.save_clip}
                onChange={value =>
                  setSettings(prev =>
                    prev ? { ...prev, hotkey: { ...prev.hotkey, save_clip: value } } : null
                  )
                }
                placeholder="Click to set hotkey (e.g., F9)"
              />
              <p className="mt-1 text-xs text-text-muted">
                Press this key combination to save the last{' '}
                {formatDuration(settings.buffer_seconds)} as a clip (
                {settings.video.codec === 'av1' && settings.video.encoder !== 'x264'
                  ? 'H.264 reference ≈'
                  : 'typically ≈'}
                {estimatedSize.typical})
              </p>
            </div>
          </section>

          {/* Startup & Behavior */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Power className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">Startup & Behavior</h2>
            </div>

            <div className="space-y-4">
              {/* Start with Windows */}
              <div className="flex items-center justify-between">
                <div>
                  <div className="block text-sm font-medium text-text-primary">
                    Start with Windows
                  </div>
                  <p className="text-xs text-text-muted">
                    Automatically run ClipVault when you log in
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!!settings.ui?.start_with_windows}
                  aria-label="Start with Windows"
                  disabled={isSettingStartup || saving}
                  onClick={async () => {
                    if (isSettingStartup || saving) return
                    const enabled = !settings.ui?.start_with_windows
                    const update = (prev: AppSettings | null) =>
                      prev && { ...prev, ui: { ...prev.ui, start_with_windows: enabled } }
                    setIsSettingStartup(true)
                    setError(null)
                    try {
                      const result = await window.electronAPI.setStartup(enabled)
                      if (!result.success) {
                        setError(result.error || 'Failed to update startup setting')
                        return
                      }
                      setSettings(update)
                      setOriginalSettings(update)
                    } catch (error) {
                      setError('Failed to update startup setting')
                      console.error('Failed to set startup:', error)
                    } finally {
                      setIsSettingStartup(false)
                    }
                  }}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    settings.ui?.start_with_windows ? 'bg-accent-primary' : 'bg-accent-disabled'
                  } ${isSettingStartup ? 'cursor-not-allowed opacity-60' : ''}`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      settings.ui?.start_with_windows ? 'translate-x-[22px]' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Pause While Away */}
              <div className="flex items-center justify-between gap-6">
                <div>
                  <div className="block text-sm font-medium text-text-primary">
                    Pause while you&apos;re away
                  </div>
                  <p className="text-xs text-text-muted">
                    Rests when the PC is locked, the display is off, or nothing was touched, played
                    or heard for 5 minutes. Keeps the last {formatDuration(settings.buffer_seconds)}{' '}
                    and continues the moment you&apos;re back.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.video.pause_when_away !== false}
                  aria-label="Pause while you're away"
                  onClick={() =>
                    updateVideoSetting('pause_when_away', settings.video.pause_when_away === false)
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                    settings.video.pause_when_away !== false
                      ? 'bg-accent-primary'
                      : 'bg-accent-disabled'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      settings.video.pause_when_away !== false
                        ? 'translate-x-[22px]'
                        : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Library Hover Preview */}
              <div className="flex items-center justify-between">
                <div>
                  <div className="block text-sm font-medium text-text-primary">
                    Library hover preview
                  </div>
                  <p className="text-xs text-text-muted">
                    Play a muted video preview when hovering clips in the library
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.ui?.library_hover_preview !== false}
                  aria-label="Library hover preview"
                  onClick={() =>
                    setSettings(prev =>
                      prev
                        ? {
                            ...prev,
                            ui: {
                              ...(prev.ui || {}),
                              library_hover_preview: !(prev.ui?.library_hover_preview ?? true),
                            },
                          }
                        : null
                    )
                  }
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    settings.ui?.library_hover_preview !== false
                      ? 'bg-accent-primary'
                      : 'bg-accent-disabled'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      settings.ui?.library_hover_preview !== false
                        ? 'translate-x-[22px]'
                        : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Hardware Acceleration */}
              <div className="flex items-center justify-between">
                <div className="pr-4">
                  <div className="block text-sm font-medium text-text-primary">
                    Hardware acceleration
                  </div>
                  <p className="text-xs text-text-muted">
                    Use the graphics card to show ClipVault and play clips. Turns itself off if the
                    graphics driver keeps crashing. Applies the next time ClipVault starts.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.ui?.hardware_acceleration !== false}
                  aria-label="Hardware acceleration"
                  onClick={() =>
                    setSettings(prev =>
                      prev
                        ? {
                            ...prev,
                            ui: {
                              ...(prev.ui || {}),
                              hardware_acceleration: !(prev.ui?.hardware_acceleration ?? true),
                            },
                          }
                        : null
                    )
                  }
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    settings.ui?.hardware_acceleration !== false
                      ? 'bg-accent-primary'
                      : 'bg-background-tertiary'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      settings.ui?.hardware_acceleration !== false
                        ? 'translate-x-6'
                        : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              {/* Show Notifications */}
              <div className="flex items-center justify-between">
                <div>
                  <div className="block text-sm font-medium text-text-primary">
                    Show save notifications
                  </div>
                  <p className="text-xs text-text-muted">
                    Display a tray notification when a clip is saved
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.ui?.show_notifications !== false}
                  aria-label="Show save notifications"
                  onClick={() =>
                    setSettings(prev =>
                      prev
                        ? {
                            ...prev,
                            ui: {
                              ...(prev.ui || {}),
                              show_notifications: !(prev.ui?.show_notifications ?? true),
                            },
                          }
                        : null
                    )
                  }
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    settings.ui?.show_notifications !== false
                      ? 'bg-accent-primary'
                      : 'bg-accent-disabled'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      settings.ui?.show_notifications !== false
                        ? 'translate-x-[22px]'
                        : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Play Sound */}
              <div className="flex items-center justify-between">
                <div>
                  <div className="block text-sm font-medium text-text-primary">
                    Play sound on save
                  </div>
                  <p className="text-xs text-text-muted">
                    Play a sound effect when a clip is saved
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.ui?.play_sound !== false}
                  aria-label="Play sound on save"
                  onClick={() =>
                    setSettings(prev =>
                      prev
                        ? {
                            ...prev,
                            ui: {
                              ...(prev.ui || {}),
                              play_sound: !(prev.ui?.play_sound ?? true),
                            },
                          }
                        : null
                    )
                  }
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    settings.ui?.play_sound !== false ? 'bg-accent-primary' : 'bg-accent-disabled'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      settings.ui?.play_sound !== false ? 'translate-x-[22px]' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            </div>
          </section>

          {/* Info */}
          <section className="rounded-xl border border-border bg-background-secondary p-6">
            <div className="mb-4 flex items-center gap-2">
              <Info className="h-5 w-5 text-accent-primary" />
              <h2 className="text-lg font-semibold text-text-primary">About</h2>
            </div>

            <div className="space-y-2 text-sm text-text-secondary">
              <p>ClipVault - Lightweight game clipping tool</p>
              <p>
                Settings are saved to{' '}
                <code className="rounded bg-background-tertiary px-2 py-1 text-text-primary">
                  %APPDATA%\ClipVault\settings.json
                </code>
              </p>
              <p className="text-text-muted">
                Recording changes restart the replay buffer. Library and export preferences apply
                immediately.
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
