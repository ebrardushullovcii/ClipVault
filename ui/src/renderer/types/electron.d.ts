export interface VideoMetadata {
  duration: number
  width: number
  height: number
  fps: number
  bitrate: number
  size: number
  format: string
  videoCodec: string
  audioTracks: number
  audioCodecs?: string[]
}

export interface AudioTrackState {
  enabled: boolean
  muted?: boolean
  volume?: number
}

export type AudioTrackSetting = boolean | AudioTrackState

export type PerAppTrackRole = 'game' | 'custom'

export interface PerAppTrackConfig {
  id: string
  name: string
  role: PerAppTrackRole
  enabled: boolean
  apps: string[]
}

export interface CustomGameConfig {
  name: string
  executable: string
}

export interface ClipAudioTrackMetadata {
  index: number // 1-based MP4 audio track index (1..6)
  id: string
  label: string
  role: 'system' | 'system-backup' | 'microphone' | 'game' | 'custom'
  apps?: string[]
  hasAudio?: boolean
  enabled: boolean
  muted: boolean
  volume: number
}

export interface ClipMetadata {
  favorite?: boolean
  tags?: string[]
  game?: string
  trim?: {
    start: number
    end: number
  }
  audio?: {
    mode?: 'per-app' | 'system-backup'
    track1?: AudioTrackSetting
    track2?: AudioTrackSetting
    tracks?: ClipAudioTrackMetadata[]
  }
  playheadPosition?: number
  lastModified?: string
}

export interface ClipInfo {
  id: string
  filename: string
  path: string
  size: number
  createdAt: string
  modifiedAt: string
  metadata: ClipMetadata | null
  // What ffprobe found earlier, while the file is unchanged since.
  video?: VideoMetadata
}

export interface AudioTrackUrls {
  track1?: string
  track2?: string
  tracks?: Record<number, string>
  trackCount?: number
  error?: string
}

export interface RunningAudioAppInfo {
  executable: string
  displayName: string
  hasAudioSession: boolean
  category: 'voice' | 'music' | 'browser' | 'media' | 'other'
  isGame: boolean
  gameName?: string
}

export interface InstalledAudioAppInfo {
  executable: string
  displayName: string
  category: 'voice' | 'music' | 'browser' | 'media' | 'other'
  suggestedTrack?: string
  installed: boolean
}

export interface InstalledGameInfo {
  name: string
  executable: string
  installDir: string
  source: string
}

export interface AudioAppsDiscoveryResult {
  loopbackSupported: boolean
  runningApps: RunningAudioAppInfo[]
  installedApps: InstalledAudioAppInfo[]
  catalogApps?: InstalledAudioAppInfo[]
  installedGames: InstalledGameInfo[]
}

// Editor state for persistence (saved in clips-metadata folder)
export type EditorState = ClipMetadata

export type GpuVendor = 'nvidia' | 'amd' | 'intel'
export type VideoEncoder = 'auto' | 'nvenc' | 'amf' | 'qsv' | 'x264'

export interface AppSettings {
  output_path: string
  buffer_seconds: number
  video: {
    width: number
    height: number
    fps: number
    encoder: VideoEncoder
    codec: 'h264' | 'av1'
    adaptive_quantization: boolean
    quality: number
    nvenc_preset: 'p1' | 'p2' | 'p3' | 'p4' | 'p5' | 'p6' | 'p7'
    capture_method: 'auto' | 'dxgi' | 'wgc'
    capture_target: 'monitor' | 'game' | 'hybrid' | 'window'
    capture_window: string
    capture_cursor: boolean
    monitor: number
    monitor_id?: string
    pause_when_away?: boolean
  }
  audio: {
    sample_rate: number
    bitrate: number
    system_audio_enabled: boolean
    microphone_enabled: boolean
    system_audio_device_id?: string
    microphone_device_id?: string
    capture_mode?: 'classic' | 'per_app'
    per_app_tracks?: PerAppTrackConfig[]
  }
  games?: {
    custom_games?: CustomGameConfig[]
    ignored_executables?: string[]
  }
  hotkey: {
    save_clip: string
  }
  editor?: {
    skip_seconds?: number
  }
  export?: {
    codec?: ExportCodec
    target_size_mb?: number | 'original'
    fps?: number | 'original'
    resolution?: string
  }
  ui?: {
    show_notifications?: boolean
    play_sound?: boolean
    minimize_to_tray?: boolean
    start_with_windows?: boolean
    library_hover_preview?: boolean
    hardware_acceleration?: boolean
    first_run_completed?: boolean
  }
  launcher?: {
    autostart_backend?: boolean
    backend_mode?: string
    single_instance?: boolean
  }
  social?: {
    discord?: {
      webhook_url?: string
      default_message_template?: string
    }
    youtube?: {
      auth_mode?: 'managed' | 'custom'
      client_id?: string
      client_secret?: string
      channel_id?: string
      channel_title?: string
      default_privacy?: 'private' | 'unlisted' | 'public'
      default_title_template?: string
      default_description?: string
      default_tags?: string[]
    }
  }
}

export type ExportCodec = 'h264' | 'av1'

export interface ExportDefaults {
  codec: ExportCodec
  targetSizeMB: number | 'original'
  fps: number | 'original'
  resolution: string
}

export interface ExportAudioTrackParam {
  index: number // 1-based audio track index (1..6)
  enabled: boolean
  volume: number
}

export interface ExportParams {
  clipPath: string
  exportFilename: string
  trimStart: number
  trimEnd: number
  audioTrack1: boolean
  audioTrack2: boolean
  audioTrack1Volume?: number
  audioTrack2Volume?: number
  audioTracks?: ExportAudioTrackParam[]
  targetSizeMB?: number | 'original'
  exportCodec?: ExportCodec
  exportFps?: number
  exportResolution?: string
}

export interface ExportResult {
  success: boolean
  filePath?: string
  notice?: string // Shown to the user, e.g. when another codec had to be used
  error?: string
}

export type { TrimInPlaceParams } from '../../shared/types'

export interface TrimInPlaceResult {
  success: boolean
  newDuration: number
  warning?: string
}

export interface AudioDeviceInfo {
  id: string
  name: string
  type: 'output' | 'input'
  is_default: boolean
}

export interface DialogAPI {
  save: (options: Electron.SaveDialogOptions) => Promise<Electron.SaveDialogReturnValue>
  openFolder: () => Promise<Electron.OpenDialogReturnValue>
  openExecutable: () => Promise<Electron.OpenDialogReturnValue>
}

export interface EditorAPI {
  exportClip: (params: ExportParams) => Promise<ExportResult>
  trimInPlace: (params: TrimInPlaceParams) => Promise<TrimInPlaceResult>
  saveState: (clipId: string, state: EditorState) => Promise<boolean>
  loadState: (clipId: string) => Promise<EditorState | null>
}

export interface RecorderStatusInfo {
  running: boolean
  recording: boolean
  text: string
}

export interface MonitorInfo {
  id: number
  device_id?: string
  name: string
  width: number
  height: number
  x: number
  y: number
  primary: boolean
}

export interface CaptureWindowInfo {
  id: string
  title: string
  executable: string
  minimized: boolean
}

export interface ElectronAPI {
  getSettings: () => Promise<AppSettings>
  saveSettings: (
    settings: AppSettings
  ) => Promise<{ success: boolean; restarted?: boolean; restartRequired?: boolean; error?: string }>
  restartBackend: () => Promise<{ success: boolean; restarted?: boolean }>
  getRecorderStatus: () => Promise<RecorderStatusInfo>
  getMonitors: () => Promise<MonitorInfo[]>
  getGpuVendors: () => Promise<GpuVendor[]>
  getCaptureWindows: () => Promise<CaptureWindowInfo[]>
  getAudioDevices: (type: 'output' | 'input') => Promise<AudioDeviceInfo[]>
  getAudioApps: () => Promise<AudioAppsDiscoveryResult>
  setStartup: (enabled: boolean) => Promise<{ success: boolean; error?: string }>
  getClipsList: () => Promise<ClipInfo[]>
  getClipPaths: () => Promise<string[]>
  getClip: (clipId: string) => Promise<ClipInfo | null>
  saveClipMetadata: (clipId: string, metadata: ClipMetadata) => Promise<boolean>
  getClipMetadata: (clipId: string) => Promise<ClipMetadata | null>
  deleteClip: (clipId: string) => Promise<{ success: boolean }>
  /** `cutMs` is where the picture is taken; 0 is the beginning of the clip. */
  generateThumbnail: (
    clipId: string,
    videoPath: string,
    cutMs: number,
    visible?: boolean,
    forceRefresh?: boolean
  ) => Promise<string>
  getExistingThumbnails: () => Promise<{ [clipId: string]: { [cutMs: number]: string } }>
  getVideoMetadata: (videoPath: string) => Promise<VideoMetadata>
  extractAudioTracks: (
    clipId: string,
    videoPath: string,
    options?: { forceReextract?: boolean; trackIndices?: number[] }
  ) => Promise<AudioTrackUrls>
  cancelAudioExtraction: (clipId: string) => Promise<void>
  getVideoFileUrl: (
    filename: string
  ) => Promise<{ success: boolean; url?: string; path?: string; error?: string }>
  showExportPreview: (filePath: string) => Promise<{ success: boolean; error?: string }>
  openExternal: (url: string) => Promise<{ success: boolean; error?: string }>
  social: {
    testDiscordWebhook: (webhookUrl: string) => Promise<{ success: boolean; error?: string }>
    youtubeGetProviderInfo: () => Promise<{
      success: boolean
      error?: string
      managedAvailable: boolean
      activeMode: 'managed' | 'custom'
      recommendedMode: 'managed' | 'custom'
    }>
    youtubeStartDeviceAuth: (params: {
      mode?: 'managed' | 'custom'
      clientId?: string
      clientSecret?: string
    }) => Promise<{
      success: boolean
      error?: string
      mode?: 'managed' | 'custom'
      deviceCode?: string
      userCode?: string
      verificationUrl?: string
      expiresInSeconds?: number
      intervalSeconds?: number
    }>
    youtubePollDeviceAuth: (params: { deviceCode: string }) => Promise<{
      success: boolean
      pending?: boolean
      intervalSeconds?: number
      error?: string
      mode?: 'managed' | 'custom'
      channelId?: string
      channelTitle?: string
    }>
    youtubeDisconnect: () => Promise<{ success: boolean; error?: string }>
  }
  cleanupOrphanedCache: () => Promise<{ deletedCount: number; errors: string[] }>
  getCacheStats: () => Promise<{
    thumbnailCount: number
    thumbnailSize: number
    audioCount: number
    audioSize: number
    totalSize: number
    thumbnailSizeFormatted: string
    audioSizeFormatted: string
    totalSizeFormatted: string
  } | null>
  openClipsFolder: () => Promise<void>
  showSaveDialog: (options: Electron.SaveDialogOptions) => Promise<Electron.SaveDialogReturnValue>
  dialog: DialogAPI
  editor: EditorAPI
  getGamesDatabase: () => Promise<{
    success: boolean
    data?: { games: GameEntry[] }
    error?: string
  }>
  on: (channel: string, callback: (data: unknown) => void) => (() => void) | undefined
}

export interface GameEntry {
  name: string
  processNames: string[]
  twitchId: string
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

export {}
