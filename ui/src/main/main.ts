import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  protocol,
  Menu,
  nativeImage,
  Rectangle,
  screen,
  clipboard,
  safeStorage,
} from 'electron'
import { dirname, join, basename, resolve, relative, isAbsolute } from 'path'
import { pathToFileURL } from 'url'
import {
  readFile,
  writeFile,
  readdir,
  stat,
  lstat,
  appendFile,
  realpath as fsRealpath,
  mkdir,
  unlink as fsUnlinkAsync,
  rename,
  copyFile,
} from 'fs/promises'
import { existsSync, readFileSync, statSync, appendFileSync } from 'fs'
import ffmpeg from 'fluent-ffmpeg'
import { execFile, type ChildProcess } from 'child_process'
import { constants as osConstants, cpus, setPriority } from 'os'
import { promisify } from 'util'
import {
  cleanupExpiredExports,
  cleanupOrphanedCache,
  EXPORT_AUTO_DELETE_DEFAULT_DAYS,
  EXPORT_AUTO_DELETE_INTERVAL_MS,
  normalizeExportAutoDeleteDays,
} from './cleanup'
import { parsePictureFile, pictureCutMs, pictureFile } from './clipCut'
import {
  createExportRunner,
  exportEncoderChain,
  exportEncoderOptions,
  exportThreads,
  gpuVendorsFromInfo,
  type ExportEncoder,
  type GpuVendor,
} from './exportEncoders'
import { exportPreviewTemplate } from './exportPreviewTemplate'
import {
  exportPercent,
  exportVideoFilters,
  isAtFloor,
  longestDuration,
  planBitrate,
  stepDown,
  type BitratePlan,
  type ExportShape,
} from './exportSize'
import { removeFileWithRetry } from './fileRemoval'
import { audioDeviceReader } from './audioDevices'
import { ThumbnailQueue } from './thumbnailQueue'
import { ClipsWatcher } from './clipsWatcher'
import { GpuMode, STABLE_AFTER_MS } from './gpuMode'
import { readMp4Info } from './mp4Info'
import { VideoMetadataCache, type VideoMetadata } from './videoMetadata'
import {
  isRecorderRunning,
  readRecorderStatus,
  repairStartWithWindows,
  restartRecorder,
  setStartWithWindows,
  startRecorder,
  watchRecorderStatus,
} from './recorder'

const thumbnailLogPath = join(app.getPath('userData'), 'thumbnail.log')
const execFileAsync = promisify(execFile)

function logThumbnail(message: string): void {
  const timestamp = new Date().toISOString()
  const logLine = `[${timestamp}] ${message}\n`
  console.log('[Thumbnail]', message)
  void appendFile(thumbnailLogPath, logLine).catch(error =>
    console.warn('Could not append thumbnail log:', error)
  )
}

// Get the directory containing the main script
const appPath = process.argv[1] || process.cwd()
const appDir = dirname(appPath)

// Path to drag icon for file drag operations (64x64 PNG)
// Try multiple locations for dev vs production
const dragIconPaths = [
  join(appDir, '..', '..', '..', '64x64.png'), // Dev mode
  join(process.resourcesPath, '64x64.png'), // Production - resources folder
  join(process.resourcesPath, 'app.asar', '64x64.png'), // Production - inside asar
  join(app.getAppPath(), '64x64.png'), // Alternative production path
]

const dragIconPath = dragIconPaths.find(p => existsSync(p)) || dragIconPaths[0]

if (process.platform === 'win32') {
  app.setAppUserModelId('com.clipvault.editor')
}

function resolveWindowIcon(): Electron.NativeImage | undefined {
  const iconPaths: string[] = []

  if (process.platform === 'win32') {
    iconPaths.push(
      join(process.resourcesPath, 'icon.ico'),
      join(app.getAppPath(), 'public', 'icons', 'icon.ico'),
      join(appDir, '..', '..', 'public', 'icons', 'icon.ico')
    )
  }

  iconPaths.push(...dragIconPaths)

  const iconPath = iconPaths.find(p => existsSync(p))
  if (!iconPath) {
    return undefined
  }

  const icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) {
    return undefined
  }

  return icon
}

// Electron installs its own exception handler. Never continue a damaged main process.
process.on('uncaughtException', error => {
  console.error('Fatal error in ClipVault UI:', error)
  try {
    // Packaged windows may have no console. Flush the diagnostic before exiting.
    appendFileSync(
      join(app.getPath('userData'), 'fatal.log'),
      new Date().toISOString() + ' ' + (error?.stack ?? String(error)) + '\n'
    )
  } catch (logError) {
    console.error('Could not log fatal error:', logError)
  } finally {
    app.exit(1)
  }
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

// Keep references to prevent garbage collection
let mainWindow: BrowserWindow | null = null
function sendToMain(channel: string, data: unknown) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, data)
  }
}
let isQuitting = false
let suppressFileWatcher = false

// Requests from the window that are still being worked on, such as an export.
// ClipVault does not exit in the middle of one, even with its window closed.
let runningRequests = 0
const registerHandler = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) =>
  registerHandler(channel, async (event, ...args) => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error('Rejected IPC from an unexpected frame.')
    }
    runningRequests += 1
    try {
      return await listener(event, ...args)
    } finally {
      runningRequests -= 1
    }
  })

// Closing the window frees everything it used; the recorder carries on by
// itself. A short delay makes opening it again right away instant.
const EXIT_DELAY_MS = 60_000
// The portable version runs from a temporary folder that Windows clears as soon
// as this process ends, so it has to outlive its recorder.
const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE)
let exitTimer: NodeJS.Timeout | null = null

function exitWhenIdle(): void {
  if (exitTimer) clearTimeout(exitTimer)
  exitTimer = setTimeout(() => {
    exitTimer = null
    if (mainWindow?.isVisible()) return
    // An export preview is a window of its own and can stay open for longer.
    if (runningRequests > 0 || BrowserWindow.getAllWindows().some(window => window.isVisible())) {
      exitWhenIdle()
    } else if (isPortable && isRecorderRunning()) {
      mainWindow?.destroy()
      exitWhenIdle()
    } else {
      app.quit()
    }
  }, EXIT_DELAY_MS)
}

// True until the first window exists, and while a later one is being created. Opening ClipVault
// again in that time (the second half of a double-click, an impatient click on the tray icon)
// asks for the window that is about to appear anyway. Windows can deliver that request in the
// middle of `new BrowserWindow()`, before `mainWindow` is set.
let isWindowComing = true
let openedWhileStarting = false

function showMainWindow(): void {
  if (isWindowComing) {
    openedWhileStarting = true
    return
  }
  if (exitTimer) clearTimeout(exitTimer)
  exitTimer = null
  if (!mainWindow) {
    void createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

type WindowState = {
  bounds: Rectangle
  isMaximized: boolean
}

const windowStatePath = join(app.getPath('userData'), 'window-state.json')
const defaultWindowBounds = { width: 1400, height: 900 }
const minWindowBounds = { width: 1000, height: 600 }

function isBoundsVisible(bounds: Rectangle): boolean {
  return screen.getAllDisplays().some(display => {
    const area = display.workArea
    return (
      bounds.x + bounds.width > area.x &&
      bounds.y + bounds.height > area.y &&
      bounds.x < area.x + area.width &&
      bounds.y < area.y + area.height
    )
  })
}

function readWindowState(): WindowState | null {
  try {
    if (!existsSync(windowStatePath)) {
      return null
    }
    const raw = readFileSync(windowStatePath, 'utf-8')
    const parsed = JSON.parse(raw) as WindowState
    if (!parsed?.bounds) {
      return null
    }
    return parsed
  } catch (error) {
    console.warn('Failed to read window state:', error)
    return null
  }
}

async function writeWindowState(state: WindowState): Promise<void> {
  try {
    await writeFile(windowStatePath, JSON.stringify(state))
  } catch (error) {
    console.warn('Failed to write window state:', error)
  }
}

let windowStateSaveTimer: NodeJS.Timeout | null = null

function scheduleWindowStateSave(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return
  }
  if (windowStateSaveTimer) {
    clearTimeout(windowStateSaveTimer)
  }
  windowStateSaveTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return
    }
    if (mainWindow.isMinimized()) {
      return
    }
    const isMaximized = mainWindow.isMaximized()
    const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds()
    const clampedBounds: Rectangle = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(bounds.width, minWindowBounds.width),
      height: Math.max(bounds.height, minWindowBounds.height),
    }
    void writeWindowState({ bounds: clampedBounds, isMaximized })
  }, 300)
}

function saveWindowStateImmediate(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return
  }
  if (mainWindow.isMinimized()) {
    return
  }
  const isMaximized = mainWindow.isMaximized()
  const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds()
  const clampedBounds: Rectangle = {
    x: bounds.x,
    y: bounds.y,
    width: Math.max(bounds.width, minWindowBounds.width),
    height: Math.max(bounds.height, minWindowBounds.height),
  }
  void writeWindowState({ bounds: clampedBounds, isMaximized })
}

// Backend paths
const getBackendPaths = () => ({
  backendPath: isDev
    ? join(appDir, '..', '..', '..', 'bin', 'ClipVault.exe')
    : join(process.resourcesPath, 'bin', 'ClipVault.exe'),
})

async function ensureRecorder(): Promise<void> {
  const { backendPath } = getBackendPaths()
  if (await startRecorder(backendPath)) return
  dialog.showMessageBoxSync({
    type: 'error',
    title: 'ClipVault cannot record',
    message: 'The ClipVault recorder could not be started',
    detail: `Path: ${backendPath}\n\nReinstalling ClipVault usually fixes this. Your clips are not affected.`,
  })
}

// App configuration
const isDev = process.env.NODE_ENV === 'development'
const thumbnailsPath = join(app.getPath('userData'), 'thumbnails')

// Settings file path - use standard AppData location (same as C++ backend)
// MUST be defined before getClipsPath() which uses it
const getSettingsPath = (): string => {
  // Use process.env.APPDATA to match C++ backend's CSIDL_APPDATA
  // This ensures both backend and UI use exact same path
  const appDataPath = process.env.APPDATA || app.getPath('appData')
  return join(appDataPath, 'ClipVault', 'settings.json')
}

// Draw with the graphics card unless the user, the command line (--disable-gpu) or this PC's crash
// record says otherwise. Must run before the app is ready.
const readHardwareAccelerationSetting = (): boolean => {
  try {
    return JSON.parse(readFileSync(getSettingsPath(), 'utf-8')).ui?.hardware_acceleration !== false
  } catch {
    return true
  }
}
const gpuMode = new GpuMode(
  join(app.getPath('userData'), 'gpu-state.json'),
  app.getVersion(),
  !app.commandLine.hasSwitch('disable-gpu') && readHardwareAccelerationSetting()
)
if (!gpuMode.hardware) {
  app.disableHardwareAcceleration()
}
app.on('child-process-gone', (_event, details) => {
  if (details.type !== 'GPU' || details.reason === 'clean-exit' || details.reason === 'killed') {
    return
  }
  console.error('GPU process crashed!', details)
  gpuMode.crashed()
})
app.on('before-quit', () => gpuMode.settle(false))

// Default clips path - single source of truth for fallback
// OneDrive can take over the Videos folder. Uploading every clip and evicting
// it from disk later is not what anyone expects from a clip recorder.
const defaultClipsPath = (() => {
  const videos = app.getPath('videos')
  const oneDrives = [
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial,
  ]
  const synced = oneDrives.some(
    folder => folder && resolve(videos).toLowerCase().startsWith(resolve(folder).toLowerCase())
  )
  return join(synced ? app.getPath('home') : videos, 'ClipVault')
})()

// A settings save, backup restore or external edit can change the library between IPC calls.
let cachedClipsPath: { version: string; path: string } | undefined

function getClipsPath(): string {
  try {
    const settingsPath = getSettingsPath()
    const info = statSync(settingsPath, { throwIfNoEntry: false })
    if (info) {
      const version = `${info.mtimeMs}|${info.size}|${info.ctimeMs}|${info.ino}`
      if (cachedClipsPath?.version === version) return cachedClipsPath.path
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      const path =
        (typeof settings.output_path === 'string' && settings.output_path.trim()) ||
        defaultClipsPath
      cachedClipsPath = { version, path }
      return path
    }
  } catch (error) {
    console.error('Failed to read clips path from settings:', error)
  }
  cachedClipsPath = undefined
  return defaultClipsPath
}

async function ensureClipsDirectory(): Promise<void> {
  const clipsDir = getClipsPath()
  if (!existsSync(clipsDir)) {
    await mkdir(clipsDir, { recursive: true })
  }
}

// Configure FFmpeg path for bundled version
// In dev mode, look in project root bin folder
// In production, look in resources/bin
const ffmpegPath = isDev
  ? join(appDir, '..', '..', '..', 'bin', 'ffmpeg.exe')
  : join(process.resourcesPath, 'bin', 'ffmpeg.exe')
const ffprobePath = isDev
  ? join(appDir, '..', '..', '..', 'bin', 'ffprobe.exe')
  : join(process.resourcesPath, 'bin', 'ffprobe.exe')

console.log('FFmpeg paths:', { isDev, ffmpegPath, ffprobePath })

if (existsSync(ffmpegPath)) {
  ffmpeg.setFfmpegPath(ffmpegPath)
  process.env.PATH = `${dirname(ffmpegPath)};${process.env.PATH}`
  console.log('Using bundled FFmpeg:', ffmpegPath)
} else {
  console.warn('FFmpeg not found at:', ffmpegPath)
}

if (existsSync(ffprobePath)) {
  ffmpeg.setFfprobePath(ffprobePath)
  console.log('Using bundled FFprobe:', ffprobePath)
} else {
  console.warn('FFprobe not found at:', ffprobePath)
}

console.log('Config:', {
  clipsPath: getClipsPath(),
  thumbnailsPath,
  userData: app.getPath('userData'),
})

// Versions up to 2.0.1 registered this window to start with Windows. Now that
// only means starting the recorder.
const isStartupMode = process.argv.includes('--startup')
const isWinUnpackedBuild = !isDev && process.execPath.toLowerCase().includes('\\win-unpacked\\')
let unpackedBuildWarningShown = false

// Single instance lock - prevent multiple app instances
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  console.log('Another instance is already running. Quitting.')
  // Not quit(): that lets the start below run on until the app is ready.
  app.exit()
} else {
  // Opening ClipVault again shows this window and brings back an exited recorder.
  app.on('second-instance', (_, commandLine) => {
    if (!commandLine.includes('--startup')) showMainWindow()
    void ensureRecorder()
  })
}

// Register custom protocol before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'clipvault',
    privileges: {
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

function restrictNavigation(window: BrowserWindow) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('will-redirect', event => event.preventDefault())
  window.webContents.on('will-attach-webview', event => event.preventDefault())
}

async function createWindow() {
  console.log('Creating main window...')
  gpuMode.begin()
  const windowIcon = resolveWindowIcon()
  const savedWindowState = readWindowState()
  const useSavedBounds = savedWindowState?.bounds && isBoundsVisible(savedWindowState.bounds)
  const initialBounds = useSavedBounds
    ? {
        width: Math.max(savedWindowState.bounds.width, minWindowBounds.width),
        height: Math.max(savedWindowState.bounds.height, minWindowBounds.height),
        x: savedWindowState.bounds.x,
        y: savedWindowState.bounds.y,
      }
    : { ...defaultWindowBounds }

  isWindowComing = true
  try {
    mainWindow = new BrowserWindow({
      ...initialBounds,
      minWidth: 1000,
      minHeight: 600,
      title: 'ClipVault Editor',
      backgroundColor: '#0f0f0f',
      show: true, // Show immediately with background color
      ...(windowIcon ? { icon: windowIcon } : {}),
      webPreferences: {
        preload: isDev
          ? join(appDir, '..', 'preload', 'index.js')
          : join(process.resourcesPath, 'app.asar', 'dist', 'preload', 'index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Editor and hover previews seek directly in file:// MP4s, including from localhost.
        // Keep this until the custom protocol supports seeking recordings with a trailing index.
        webSecurity: false,
      },
      titleBarStyle: process.platform === 'win32' ? 'hidden' : 'hiddenInset',
      ...(process.platform === 'win32'
        ? {
            titleBarOverlay: {
              color: '#1a1a1a',
              symbolColor: '#ffffff',
              // One pixel short of the h-14 header so its bottom border runs under the controls.
              height: 55,
            },
          }
        : {}),
    })
  } finally {
    isWindowComing = false
  }
  restrictNavigation(mainWindow)

  if (savedWindowState?.isMaximized) {
    mainWindow.maximize()
  }

  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)
  mainWindow.on('maximize', scheduleWindowStateSave)
  mainWindow.on('unmaximize', scheduleWindowStateSave)

  // Remove default menu bar
  Menu.setApplicationMenu(null)

  // Handle renderer crashes gracefully
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('Window crashed!', details)
    if (details.reason !== 'killed' && details.reason !== 'clean-exit') {
      mainWindow?.reload()
    }
  })

  mainWindow.once('ready-to-show', () => {
    setTimeout(() => gpuMode.settle(true), STABLE_AFTER_MS)
    if (mainWindow?.isVisible()) void maybeWarnAboutUnpackedBuild()
  })

  mainWindow.on('close', event => {
    if (isQuitting) return
    event.preventDefault()
    saveWindowStateImmediate()
    mainWindow?.hide()
    exitWhenIdle()
  })

  mainWindow.on('page-title-updated', event => {
    event.preventDefault()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // F12 to toggle devtools
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12') {
      mainWindow?.webContents.toggleDevTools()
      event.preventDefault()
    }
  })

  // Load the app
  try {
    if (isDev) {
      await mainWindow.loadURL('http://localhost:5173')
      console.log('Loaded dev URL, opening devtools...')
      mainWindow.webContents.openDevTools()
    } else {
      await mainWindow.loadFile(
        join(process.resourcesPath, 'app.asar', 'dist', 'renderer', 'index.html')
      )
      console.log('Loaded production HTML file')
    }
  } catch (error) {
    console.error('Error loading window content:', error)
  }
}

async function maybeWarnAboutUnpackedBuild() {
  if (unpackedBuildWarningShown || isStartupMode || !mainWindow || !isWinUnpackedBuild) {
    return
  }

  unpackedBuildWarningShown = true
  const releaseDir = resolve(dirname(process.execPath), '..')
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Open Release Folder', 'Continue'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Unpacked Build',
    message: 'This ClipVault build is not installed.',
    detail: `You launched ClipVault from win-unpacked, which is only for smoke testing. It will not appear in Windows Search, Start menu, or Apps & features.\n\nUse ClipVault-Setup-${app.getVersion()}.exe from the release folder if you want a normal Windows installation.`,
  })

  if (response === 0) {
    const openError = await shell.openPath(releaseDir)
    if (openError) {
      console.error('Failed to open release folder:', openError)
    }
  }
}

// IPC Handlers

const defaultPerAppTracks = () => [
  {
    id: 'game',
    name: 'Game',
    role: 'game' as const,
    enabled: true,
    apps: [] as string[],
  },
  {
    id: 'voice',
    name: 'Voice Chat',
    role: 'custom' as const,
    enabled: true,
    apps: [
      'Discord.exe',
      'DiscordPTB.exe',
      'DiscordCanary.exe',
      'ts3client_win64.exe',
      'ts5client_win64.exe',
      'Guilded.exe',
      'Mumble.exe',
    ],
  },
  {
    id: 'music',
    name: 'Music',
    role: 'custom' as const,
    enabled: true,
    apps: ['Spotify.exe', 'AppleMusic.exe', 'TIDAL.exe', 'iTunes.exe', 'foobar2000.exe'],
  },
  {
    id: 'browser',
    name: 'Browser',
    role: 'custom' as const,
    enabled: true,
    apps: [
      'chrome.exe',
      'msedge.exe',
      'firefox.exe',
      'brave.exe',
      'opera.exe',
      'vivaldi.exe',
      'arc.exe',
      'zen.exe',
    ],
  },
]

// Default settings object
const defaultSettings = {
  output_path: defaultClipsPath,
  buffer_seconds: 120,
  video: {
    width: 1920,
    height: 1080,
    fps: 60,
    encoder: 'auto',
    codec: 'h264',
    adaptive_quantization: true,
    quality: 23,
    nvenc_preset: 'p3',
    capture_method: 'dxgi',
    capture_target: 'monitor',
    capture_window: '',
    capture_cursor: true,
    monitor: 0,
    monitor_id: '',
    pause_when_away: true,
  },
  audio: {
    sample_rate: 48000,
    bitrate: 160,
    system_audio_enabled: true,
    microphone_enabled: true,
    system_audio_device_id: 'default',
    microphone_device_id: 'default',
    capture_mode: 'classic' as 'classic' | 'per_app',
    per_app_tracks: defaultPerAppTracks(),
  },
  games: {
    custom_games: [] as Array<{ name: string; executable: string }>,
    ignored_executables: [] as string[],
  },
  hotkey: {
    save_clip: 'F9',
  },
  editor: {
    skip_seconds: 5,
  },
  export: {
    codec: 'av1' as 'h264' | 'av1',
    target_size_mb: 10 as number | 'original',
    fps: 'original' as number | 'original',
    resolution: 'original',
    auto_delete_enabled: false,
    auto_delete_days: EXPORT_AUTO_DELETE_DEFAULT_DAYS,
  },
  ui: {
    show_notifications: true,
    play_sound: true,
    minimize_to_tray: true,
    start_with_windows: false,
    library_hover_preview: true,
    hardware_acceleration: true,
    first_run_completed: false,
  },
  launcher: {
    autostart_backend: true,
    backend_mode: 'tray',
    single_instance: true,
  },
}

const normalizeSettings = (raw: unknown, fileExists: boolean) => {
  const base: Record<string, unknown> = raw && typeof raw === 'object' ? { ...raw } : {}
  // Older settings may contain credentials. Never bridge them in either direction.
  delete base.social
  const merged = {
    ...defaultSettings,
    ...base,
    video: {
      ...defaultSettings.video,
      ...(base.video && typeof base.video === 'object' ? base.video : {}),
    },
    audio: {
      ...defaultSettings.audio,
      ...(base.audio && typeof base.audio === 'object' ? base.audio : {}),
    },
    games: {
      ...defaultSettings.games,
      ...(base.games && typeof base.games === 'object' ? base.games : {}),
    },
    hotkey: {
      ...defaultSettings.hotkey,
      ...(base.hotkey && typeof base.hotkey === 'object' ? base.hotkey : {}),
    },
    editor: {
      ...defaultSettings.editor,
      ...(base.editor && typeof base.editor === 'object' ? base.editor : {}),
    },
    export: {
      ...defaultSettings.export,
      ...(base.export && typeof base.export === 'object' ? base.export : {}),
    },
    ui: {
      ...defaultSettings.ui,
      ...(base.ui && typeof base.ui === 'object' ? base.ui : {}),
    },
    launcher: {
      ...defaultSettings.launcher,
      ...(base.launcher && typeof base.launcher === 'object' ? base.launcher : {}),
    },
  }

  const trimmedOutputPath = typeof merged.output_path === 'string' ? merged.output_path.trim() : ''
  merged.output_path = trimmedOutputPath || defaultSettings.output_path

  if (!Number.isFinite(merged.video.monitor)) {
    merged.video.monitor = 0
  }

  if (!/^p[1-7]$/.test(merged.video.nvenc_preset)) {
    merged.video.nvenc_preset = 'p3'
  }

  if (!['auto', 'nvenc', 'amf', 'qsv', 'x264'].includes(merged.video.encoder)) {
    merged.video.encoder = 'auto'
  }

  if (!['h264', 'av1'].includes(merged.video.codec)) {
    merged.video.codec = 'h264'
  }
  if (typeof merged.video.adaptive_quantization !== 'boolean') {
    merged.video.adaptive_quantization = true
  }

  if (!['auto', 'dxgi', 'wgc'].includes(merged.video.capture_method)) {
    merged.video.capture_method = 'dxgi'
  }

  if (typeof merged.video.capture_cursor !== 'boolean') {
    merged.video.capture_cursor = true
  }
  merged.video.capture_target = ['game', 'hybrid', 'window'].includes(merged.video.capture_target)
    ? merged.video.capture_target
    : 'monitor'
  if (typeof merged.video.capture_window !== 'string') merged.video.capture_window = ''

  if (typeof merged.audio.system_audio_device_id !== 'string') {
    merged.audio.system_audio_device_id = 'default'
  }

  if (typeof merged.audio.microphone_device_id !== 'string') {
    merged.audio.microphone_device_id = 'default'
  }

  merged.audio.capture_mode = merged.audio.capture_mode === 'per_app' ? 'per_app' : 'classic'

  const rawPerAppTracks: unknown = merged.audio.per_app_tracks
  if (!Array.isArray(rawPerAppTracks) || rawPerAppTracks.length === 0) {
    merged.audio.per_app_tracks = defaultPerAppTracks()
  } else {
    merged.audio.per_app_tracks = rawPerAppTracks
      .slice(0, 4)
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
      .map((t, index) => {
        const role: 'game' | 'custom' = t.role === 'game' ? 'game' : 'custom'
        const id = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `track_${index + 1}`
        const name =
          typeof t.name === 'string' && t.name.trim()
            ? t.name.trim()
            : role === 'game'
              ? 'Game'
              : `Track ${index + 3}`
        const enabled = typeof t.enabled === 'boolean' ? t.enabled : true
        const apps = Array.isArray(t.apps)
          ? Array.from(
              new Set(
                t.apps
                  .filter((a): a is string => typeof a === 'string')
                  .map(a => a.trim())
                  .filter(Boolean)
              )
            )
          : []
        return { id, name, role, enabled, apps }
      })
    if (merged.audio.per_app_tracks.length === 0) {
      merged.audio.per_app_tracks = defaultPerAppTracks()
    }
  }

  const rawCustomGames: unknown = merged.games.custom_games
  merged.games.custom_games = Array.isArray(rawCustomGames)
    ? rawCustomGames
        .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
        .map(g => ({
          name: typeof g.name === 'string' ? g.name.trim() : '',
          executable: typeof g.executable === 'string' ? g.executable.trim() : '',
        }))
        .filter(g => g.executable.length > 0)
        .map(g => ({
          name: g.name || g.executable.replace(/\.exe$/i, ''),
          executable: g.executable,
        }))
    : []

  const rawIgnoredExecutables: unknown = merged.games.ignored_executables
  merged.games.ignored_executables = Array.isArray(rawIgnoredExecutables)
    ? Array.from(
        new Set(
          rawIgnoredExecutables
            .filter((e): e is string => typeof e === 'string')
            .map(e => e.trim())
            .filter(Boolean)
        )
      )
    : []

  if (!Number.isFinite(merged.editor.skip_seconds) || merged.editor.skip_seconds < 1) {
    merged.editor.skip_seconds = defaultSettings.editor.skip_seconds
  }

  if (!['h264', 'av1'].includes(merged.export.codec)) {
    merged.export.codec = defaultSettings.export.codec
  }

  if (
    merged.export.target_size_mb !== 'original' &&
    (!Number.isFinite(merged.export.target_size_mb) || merged.export.target_size_mb <= 0)
  ) {
    merged.export.target_size_mb = defaultSettings.export.target_size_mb
  }

  if (merged.export.fps !== 'original' && ![30, 60, 120, 144].includes(merged.export.fps)) {
    merged.export.fps = defaultSettings.export.fps
  }

  if (
    typeof merged.export.resolution !== 'string' ||
    !['original', '1280x720', '1920x1080', '2560x1440', '3840x2160'].includes(
      merged.export.resolution
    )
  ) {
    merged.export.resolution = defaultSettings.export.resolution
  }

  merged.export.auto_delete_enabled = merged.export.auto_delete_enabled === true
  merged.export.auto_delete_days = normalizeExportAutoDeleteDays(merged.export.auto_delete_days)

  if (typeof merged.ui.library_hover_preview !== 'boolean') {
    merged.ui.library_hover_preview = true
  }

  if (typeof merged.ui.hardware_acceleration !== 'boolean') {
    merged.ui.hardware_acceleration = true
  }

  if (fileExists && typeof merged.ui.first_run_completed !== 'boolean') {
    merged.ui.first_run_completed = true
  }

  if (!fileExists && typeof merged.ui.first_run_completed !== 'boolean') {
    merged.ui.first_run_completed = false
  }

  return merged
}

type NormalizedSettings = ReturnType<typeof normalizeSettings>

const getConfigDir = (): string => {
  const appDataPath = process.env.APPDATA || app.getPath('appData')
  return join(appDataPath, 'ClipVault')
}

async function replaceSettingsFile(path: string, value: object) {
  const partial = path + '.partial'
  await writeFile(partial, JSON.stringify(value, null, 2), { encoding: 'utf-8', flush: true })
  await rename(partial, path)
  // Covers settings:save, startup preferences and legacy credential migration.
  if (path === getSettingsPath()) cachedClipsPath = undefined
}

// Keep older builds' secure file readable without exposing sharing credentials to the UI.
async function migrateLegacyCredentials() {
  const settingsPath = getSettingsPath()
  const fields = [
    ['client_secret', 'clientSecret'],
    ['refresh_token', 'refreshToken'],
    ['access_token', 'accessToken'],
  ] as const
  const secrets = new Map<string, string>()
  const updates = new Map<string, object>()
  for (const path of [settingsPath, settingsPath + '.backup']) {
    const settings = await readSettingsFile(path)
    if (!settings) continue
    const social = settings.social
    if (!social || typeof social !== 'object' || !('youtube' in social)) continue
    if (!social.youtube || typeof social.youtube !== 'object') continue
    const youtube = social.youtube as Record<string, unknown>
    for (const [key, secureKey] of fields) {
      const value = youtube[key]
      if (typeof value !== 'string' || !value) continue
      if (!secrets.has(secureKey)) secrets.set(secureKey, value)
      delete youtube[key]
      updates.set(path, settings)
    }
  }
  if (!updates.size) return
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage unavailable.')

  const securePath = join(getConfigDir(), 'settings.secure.json')
  const secure: Record<string, unknown> = existsSync(securePath)
    ? JSON.parse(await readFile(securePath, 'utf-8'))
    : { version: 1, provider: 'youtube' }
  if (secure.version !== 1 || secure.provider !== 'youtube')
    throw new Error('Unknown secure settings format.')
  for (const [key, value] of secrets) {
    // An existing encrypted token takes precedence over a stale plaintext backup.
    const existing = secure[key]
    if (
      typeof existing === 'string' &&
      existing &&
      safeStorage.decryptString(Buffer.from(existing, 'base64'))
    ) {
      continue
    }
    secure[key] = safeStorage.encryptString(value).toString('base64')
  }
  await replaceSettingsFile(securePath, secure)
  // Never remove the originals until every credential has been saved successfully.
  for (const [path, settings] of updates) await replaceSettingsFile(path, settings)
}

async function tryMigrateLegacyCredentials() {
  try {
    await migrateLegacyCredentials()
    return true
  } catch {
    console.warn('[Settings] Could not migrate legacy credentials. Will retry on save.')
    return false
  }
}

const persistNormalizedSettings = async (settings: NormalizedSettings): Promise<void> => {
  const configDir = getConfigDir()
  const settingsPath = getSettingsPath()

  if (!existsSync(configDir)) {
    await mkdir(configDir, { recursive: true })
  }

  const canUpdateBackup = await tryMigrateLegacyCredentials()
  const previous = await readSettingsFile(settingsPath)
  const normalizedToPersist = normalizeSettings(settings, true)
  // Preserve opaque legacy settings on disk for downgrades, only from the existing file.
  const persisted =
    previous && 'social' in previous
      ? { ...normalizedToPersist, social: previous.social }
      : normalizedToPersist
  // If secure storage failed, keep the original backup and avoid duplicating plaintext.
  if (previous && canUpdateBackup) {
    await copyFile(settingsPath, `${settingsPath}.backup`).catch(error =>
      console.warn('[Settings] Could not keep a backup:', error)
    )
  }
  await replaceSettingsFile(settingsPath, persisted)
}

const readSettingsFile = async (path: string): Promise<Record<string, unknown> | null> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf-8'))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// Brings back the last good settings when the file is unreadable. The recorder
// refuses to start on a damaged one rather than guess what to record.
const repairSettings = async (): Promise<void> => {
  const settingsPath = getSettingsPath()
  if (!existsSync(settingsPath) || (await readSettingsFile(settingsPath))) return
  const damagedPath = `${settingsPath}.damaged`
  await rename(settingsPath, damagedPath)
  cachedClipsPath = undefined
  const recovered = await readSettingsFile(`${settingsPath}.backup`)
  if (recovered) {
    await copyFile(`${settingsPath}.backup`, settingsPath)
    cachedClipsPath = undefined
  }
  console.warn(
    `[Settings] ${recovered ? 'Restored the last good settings' : 'Settings were unreadable'}; kept the damaged file as ${damagedPath}`
  )
}

const readNormalizedSettings = async (): Promise<NormalizedSettings> => {
  const settingsPath = getSettingsPath()
  const fileExists = existsSync(settingsPath)

  if (!fileExists) {
    return normalizeSettings(null, false)
  }

  try {
    const content = await readFile(settingsPath, 'utf-8')
    return normalizeSettings(JSON.parse(content), true)
  } catch (error) {
    console.error('Failed to parse settings, using defaults:', error)
    return normalizeSettings(null, false)
  }
}

const sanitizeSettingsForRenderer = (settings: NormalizedSettings): NormalizedSettings => {
  const safe = normalizeSettings(settings, true)
  // Show the switch as off when the graphics driver turned it off.
  if (gpuMode.disabledByCrashes) safe.ui.hardware_acceleration = false
  return safe
}

interface GamesDatabaseEntry {
  name: string
  processNames?: string[]
  twitchId?: string
}

interface GamesDatabaseFile {
  version?: string
  description?: string
  games: GamesDatabaseEntry[]
}

type GamesDatabaseResult = {
  success: boolean
  data?: GamesDatabaseFile | null
  sourcePath?: string
  sourceMtimeMs?: number
  error?: string
}

const GAME_TAG_SMALL_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
])

let cachedGameAliasMap: Map<string, string> | null = null
let cachedGameAliasMapSourcePath: string | null = null
let cachedGameAliasMapSourceMtimeMs = 0
const WINDOWS_RESERVED_FILENAME_CHARS_REGEX = /[<>:"/\\|?*]/
const WINDOWS_RESERVED_DEVICE_NAME_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

const isSafeClipId = (clipId: string): boolean => {
  if (
    typeof clipId !== 'string' ||
    !clipId.trim() ||
    clipId === '.' ||
    clipId === '..' ||
    /[. ]$/.test(clipId) ||
    WINDOWS_RESERVED_FILENAME_CHARS_REGEX.test(clipId) ||
    WINDOWS_RESERVED_DEVICE_NAME_REGEX.test(clipId)
  ) {
    return false
  }

  for (let index = 0; index < clipId.length; index += 1) {
    if (clipId.charCodeAt(index) < 32) {
      return false
    }
  }

  return true
}

const isSafeProtocolFilename = (fileName: string, expectedExtension: string): boolean =>
  typeof fileName === 'string' &&
  fileName.toLowerCase().endsWith(expectedExtension) &&
  isSafeClipId(fileName.slice(0, -expectedExtension.length))

const resolveProtocolResourcePath = (type: string, encodedFilename: string): string | null => {
  const fileName = decodeURIComponent(encodedFilename)

  let basePath: string
  let expectedExtension: string
  if (type === 'clip' || type === 'exported') {
    basePath = type === 'clip' ? getClipsPath() : join(getClipsPath(), 'exported-clips')
    expectedExtension = '.mp4'
  } else if (type === 'thumb') {
    basePath = thumbnailsPath
    expectedExtension = '.jpg'
  } else if (type === 'audio') {
    basePath = join(thumbnailsPath, 'audio')
    expectedExtension = '.m4a'
  } else {
    return null
  }

  if (!isSafeProtocolFilename(fileName, expectedExtension)) {
    return null
  }

  const resolvedPath = resolve(basePath, fileName)
  if (!isPathWithinRoot(basePath, resolvedPath)) {
    return null
  }

  return resolvedPath
}

const getGamesDatabasePaths = (): string[] => {
  return [
    // Development paths
    join(process.cwd(), 'config', 'games_database.json'),
    join(app.getAppPath(), '..', '..', 'config', 'games_database.json'),
    // Production paths (packaged app)
    join(process.resourcesPath, 'bin', 'config', 'games_database.json'),
    join(process.resourcesPath, 'config', 'games_database.json'),
    // Fallback to app directory
    join(app.getAppPath(), 'config', 'games_database.json'),
  ]
}

const normalizeGameLookupKey = (value: string): string => {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,4}$/i, '')
    .replace(/[\s_.-]+/g, '')
}

const looksLikeProcessName = (value: string): boolean => {
  const trimmed = value.trim()
  if (!trimmed) {
    return false
  }

  if (/\.[a-z0-9]{1,4}$/i.test(trimmed)) {
    return true
  }

  return /(?:win64|win32|shipping|launcher|client)/i.test(trimmed)
}

const toDisplayGameName = (value: string): string => {
  const cleaned = value
    .replace(/\.[a-z0-9]{1,4}$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) {
    return value.trim()
  }

  const words = cleaned.split(' ')
  return words
    .map((word, index) => {
      const lower = word.toLowerCase()
      const isMiddleWord = index > 0 && index < words.length - 1

      if (/^[A-Z0-9]{2,5}$/.test(word)) {
        return word
      }

      if (isMiddleWord && GAME_TAG_SMALL_WORDS.has(lower)) {
        return lower
      }

      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(' ')
}

const buildGameAliasMap = (games: GamesDatabaseEntry[]): Map<string, string> => {
  const aliases = new Map<string, string>()

  const addAlias = (alias: string, gameName: string) => {
    const key = normalizeGameLookupKey(alias)
    if (!key || aliases.has(key)) {
      return
    }
    aliases.set(key, gameName)
  }

  for (const game of games) {
    const canonicalName = typeof game.name === 'string' ? game.name.trim() : ''
    if (!canonicalName) {
      continue
    }

    addAlias(canonicalName, canonicalName)

    if (Array.isArray(game.processNames)) {
      for (const processName of game.processNames) {
        if (typeof processName === 'string' && processName.trim()) {
          addAlias(processName, canonicalName)
        }
      }
    }
  }

  return aliases
}

const loadGamesDatabaseFromDisk = async (): Promise<GamesDatabaseResult> => {
  const possiblePaths = getGamesDatabasePaths()

  for (const dbPath of possiblePaths) {
    try {
      if (!existsSync(dbPath)) {
        continue
      }

      const fileStats = await stat(dbPath)
      console.log('[GamesDB] Loading from:', dbPath)
      const content = await readFile(dbPath, 'utf-8')
      const parsed = JSON.parse(content) as GamesDatabaseFile

      if (!parsed || !Array.isArray(parsed.games)) {
        throw new Error('Invalid games database format')
      }

      console.log('[GamesDB] Successfully loaded', parsed.games.length, 'games')
      return {
        success: true,
        data: parsed,
        sourcePath: dbPath,
        sourceMtimeMs: fileStats.mtimeMs,
      }
    } catch (error) {
      console.log('[GamesDB] Failed to load from:', dbPath, '-', error)
    }
  }

  console.error('[GamesDB] Could not find games_database.json in any location')
  return { success: false, error: 'Games database not found', data: null }
}

const ensureGameAliasMapLoaded = async (): Promise<Map<string, string>> => {
  // Every library load and autosave comes through here, so only parse the file when it changed.
  if (cachedGameAliasMap && cachedGameAliasMapSourcePath) {
    const current = await stat(cachedGameAliasMapSourcePath).catch(() => null)
    if (current?.mtimeMs === cachedGameAliasMapSourceMtimeMs) return cachedGameAliasMap
  }

  const result = await loadGamesDatabaseFromDisk()
  if (!result.success) {
    return cachedGameAliasMap ?? new Map<string, string>()
  }

  const sourcePath = result.sourcePath ?? null
  const sourceMtimeMs = result.sourceMtimeMs ?? 0

  if (
    cachedGameAliasMap &&
    cachedGameAliasMapSourcePath === sourcePath &&
    cachedGameAliasMapSourceMtimeMs === sourceMtimeMs
  ) {
    return cachedGameAliasMap
  }

  const games = result.success && result.data?.games ? result.data.games : []

  cachedGameAliasMap = buildGameAliasMap(games)
  cachedGameAliasMapSourcePath = sourcePath
  cachedGameAliasMapSourceMtimeMs = sourceMtimeMs

  return cachedGameAliasMap
}

const ensureSafeClipScopedPath = (rootPath: string, clipId: string, suffix: string): string => {
  if (typeof clipId !== 'string' || !isSafeClipId(clipId)) {
    throw new Error('Invalid clip ID.')
  }

  const resolvedRoot = resolve(rootPath)
  const resolvedPath = resolve(resolvedRoot, `${clipId}${suffix}`)

  if (!isPathWithinRoot(resolvedRoot, resolvedPath)) {
    throw new Error('Clip path escapes the allowed root.')
  }

  return resolvedPath
}

function mp4Path(root: string, filename: string): string {
  if (!isSafeProtocolFilename(filename, '.mp4')) throw new Error('Invalid MP4 filename.')
  return ensureSafeClipScopedPath(root, filename.slice(0, -4), filename.slice(-4))
}

// Only direct children of the selected library are recordings. Never pass an
// untrusted path or URL through to FFmpeg, even when it normalizes inside the root.
function recordingPath(root: string, input: string): string {
  const path = mp4Path(root, basename(input))
  if (
    !isAbsolute(input) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(input) ||
    relative(path, input) !== ''
  ) {
    throw new Error('Invalid recording path.')
  }
  return path
}

async function recordingStats(path: string) {
  const info = await lstat(path)
  if (!info.isFile()) throw new Error('Expected a regular recording file.')
  return info
}

async function ensureLibraryFolder(path: string) {
  await mkdir(path, { recursive: true })
  // Reject junctions and symlinks, including those pointing outside the library.
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid library folder.')
}

async function existingFile(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function migrateMetadata(root: string, filename: string) {
  const suffix = '.clipvault.json'
  if (!filename.endsWith(suffix)) throw new Error('Invalid metadata filename.')
  const id = filename.slice(0, -suffix.length)
  const source = ensureSafeClipScopedPath(root, id, suffix)
  const folder = join(root, 'clips-metadata')
  const target = ensureSafeClipScopedPath(folder, id, '.json')
  if (!(await lstat(source)).isFile()) throw new Error('Invalid metadata source.')
  await ensureLibraryFolder(folder)
  const info = await existingFile(target)
  if (info && (!info.isFile() || info.nlink > 1)) throw new Error('Invalid metadata target.')
  const existing = info ? JSON.parse(await readFile(target, 'utf-8')) : {}
  const legacy = JSON.parse(await readFile(source, 'utf-8'))
  await writeFile(target, JSON.stringify({ ...existing, ...legacy }, null, 2), 'utf-8')
  await fsUnlinkAsync(source)
}

const ensureSafeClipMetadataPath = (clipId: string): string =>
  ensureSafeClipScopedPath(join(getClipsPath(), 'clips-metadata'), clipId, '.json')

const ensureSafeClipVideoPath = (clipId: string): string =>
  ensureSafeClipScopedPath(getClipsPath(), clipId, '.mp4')

const ensureSafeClipThumbnailPath = (clipId: string, cutMs: number): string =>
  ensureSafeClipScopedPath(thumbnailsPath, clipId, pictureFile('', cutMs))

/** Every picture of a clip: of its beginning, and of the cuts it had. */
const getClipThumbnailPaths = async (clipId: string): Promise<string[]> =>
  (await readdir(thumbnailsPath).catch(() => []))
    .filter(file => parsePictureFile(file)?.clipId === clipId)
    .map(file => join(thumbnailsPath, file))

// Deleting many clips asks for the pictures of each one. Listing a folder with thousands of
// pictures takes longer than deleting a clip, so deletes that follow each other share a listing.
const PICTURE_LISTING_MS = 1000
let pictureListing: { byClip: Promise<Map<string, string[]>>; listedAt: number } | null = null

/** For deleting only: a picture that is already gone must not matter to the caller. */
const getClipThumbnailPathsForDelete = async (clipId: string): Promise<string[]> => {
  if (!pictureListing || Date.now() - pictureListing.listedAt > PICTURE_LISTING_MS) {
    const byClip = readdir(thumbnailsPath)
      .catch(() => {
        if (pictureListing?.byClip === byClip) pictureListing = null
        return []
      })
      .then(files => {
        const pictures = new Map<string, string[]>()
        for (const file of files) {
          const picture = parsePictureFile(file)
          if (!picture) continue
          const paths = pictures.get(picture.clipId) ?? []
          paths.push(join(thumbnailsPath, file))
          pictures.set(picture.clipId, paths)
        }
        return pictures
      })
    pictureListing = { byClip, listedAt: Date.now() }
  }
  // The picture of the beginning is named after the clip, so it never depends on the listing.
  const beginning = ensureSafeClipThumbnailPath(clipId, 0)
  const listed = (await pictureListing.byClip).get(clipId) ?? []
  return [beginning, ...listed.filter(path => path !== beginning)]
}

const ensureSafeClipAudioCachePath = (clipId: string, trackNumber: number): string => {
  if (!Number.isInteger(trackNumber) || trackNumber < 1 || trackNumber > 6) {
    throw new Error(`Invalid audio track number: ${trackNumber}`)
  }
  return ensureSafeClipScopedPath(join(thumbnailsPath, 'audio'), clipId, `_track${trackNumber}.m4a`)
}

const getAllClipAudioCachePaths = (clipId: string): string[] =>
  [1, 2, 3, 4, 5, 6].map(track => ensureSafeClipAudioCachePath(clipId, track))

const canonicalizeGameTag = (rawGameTag: string, aliasMap: Map<string, string>): string => {
  const trimmed = rawGameTag.trim()
  if (!trimmed) {
    return ''
  }

  const aliasMatch = aliasMap.get(normalizeGameLookupKey(trimmed))
  if (aliasMatch) {
    return aliasMatch
  }

  if (!looksLikeProcessName(trimmed)) {
    return trimmed
  }

  return toDisplayGameName(trimmed)
}

const normalizeGameTagInMetadata = (
  metadata: Record<string, unknown> | null,
  aliasMap: Map<string, string>
): { metadata: Record<string, unknown> | null; changed: boolean } => {
  if (!metadata) {
    return { metadata, changed: false }
  }

  const existingGame = metadata.game
  if (typeof existingGame !== 'string') {
    return { metadata, changed: false }
  }

  const canonicalGame = canonicalizeGameTag(existingGame, aliasMap)
  if (!canonicalGame || canonicalGame === existingGame) {
    return { metadata, changed: false }
  }

  return {
    metadata: {
      ...metadata,
      game: canonicalGame,
      lastModified: new Date().toISOString(),
    },
    changed: true,
  }
}

// Get settings
ipcMain.handle('settings:get', async () => {
  try {
    const settingsPath = getSettingsPath()
    console.log('Settings path:', settingsPath)
    const normalized = await readNormalizedSettings()
    return sanitizeSettingsForRenderer(normalized)
  } catch (error) {
    console.error('Failed to read settings:', error)
    return normalizeSettings(null, false)
  }
})

// Load games database - tries multiple paths for dev and production
ipcMain.handle('games:getDatabase', async () => {
  return await loadGamesDatabaseFromDisk()
})

// Save settings and restart backend
ipcMain.handle('settings:save', async (_, settings: unknown) => {
  try {
    const settingsPath = getSettingsPath()
    const configDir = getConfigDir()
    const normalized = normalizeSettings(settings, true)
    if (normalized.video.capture_target === 'window' && !normalized.video.capture_window) {
      return { success: false, error: 'Choose a game or app window before saving.' }
    }
    const existingSettings = await readNormalizedSettings()
    if (gpuMode.disabledByCrashes) {
      if (normalized.ui.hardware_acceleration) gpuMode.retry()
      // The switch was off because of the driver, not because the user chose it.
      else normalized.ui.hardware_acceleration = existingSettings.ui.hardware_acceleration
    }

    // Ensure config directory exists
    if (!existsSync(configDir)) {
      await mkdir(configDir, { recursive: true })
    }

    if (typeof normalized.output_path === 'string' && normalized.output_path.trim()) {
      try {
        await mkdir(normalized.output_path, { recursive: true })
      } catch (mkdirError) {
        console.error('Failed to create clips directory:', mkdirError)
      }
    }

    await persistNormalizedSettings(normalized)
    console.log('Settings saved to:', settingsPath)
    startClipsWatcher(normalized.output_path)

    let cleanedExports = 0
    if (normalized.export.auto_delete_enabled) {
      try {
        const cleanupResult = await runExportAutoDelete(normalized)
        cleanedExports = cleanupResult.deletedCount
        if (cleanupResult.errors.length > 0) {
          console.warn('[Cleanup] Export auto-delete warnings:', cleanupResult.errors)
        }
      } catch (cleanupError) {
        console.error('[Cleanup] Export auto-delete failed after saving settings:', cleanupError)
      }
    }

    // Editor, export and library preferences do not affect the rolling recorder.
    const backendSettings = (value: typeof normalized) => ({
      output_path: value.output_path,
      buffer_seconds: value.buffer_seconds,
      video: value.video,
      audio: value.audio,
      games: value.games,
      hotkey: value.hotkey,
      launcher: value.launcher,
      first_run_completed: value.ui.first_run_completed,
      show_notifications: value.ui.show_notifications,
      play_sound: value.ui.play_sound,
    })
    const restartRequired =
      JSON.stringify(backendSettings(existingSettings)) !==
      JSON.stringify(backendSettings(normalized))
    const restarted = restartRequired ? await restartRecorder(getBackendPaths().backendPath) : false

    return { success: true, restarted, restartRequired, cleanedExports }
  } catch (error) {
    console.error('Failed to save settings:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('recorder:getStatus', () => readRecorderStatus())

// Restart backend manually
ipcMain.handle('backend:restart', async () => {
  try {
    const restarted = await restartRecorder(getBackendPaths().backendPath)
    return { success: true, restarted }
  } catch (error) {
    console.error('Failed to restart backend:', error)
    throw error
  }
})

// Set start with Windows
ipcMain.handle('settings:setStartup', async (_, enabled: boolean) => {
  try {
    const undo = await setStartWithWindows(getBackendPaths().backendPath, enabled)
    const settings = await readNormalizedSettings()
    settings.ui.start_with_windows = enabled
    try {
      await persistNormalizedSettings(settings)
    } catch (persistError) {
      await undo().catch(error => console.error('[Startup] Could not undo the change:', error))
      throw persistError
    }

    return { success: true }
  } catch (error) {
    console.error('Failed to set startup:', error)
    return { success: false, error: String(error) }
  }
})

// Get monitor information
ipcMain.handle('system:getMonitors', async () => {
  // Ask the recorder: Windows and Chromium can number displays differently, and
  // Chromium reports scaled sizes instead of the pixels that get recorded.
  try {
    const { stdout } = await execFileAsync(getBackendPaths().backendPath, ['--list-monitors'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    const monitors: Array<Record<string, unknown>> = JSON.parse(stdout)
    return monitors.map((monitor, index) => ({ ...monitor, name: `Monitor ${index + 1}` }))
  } catch (error) {
    console.warn('Could not list monitors through the recorder:', error)
  }
  try {
    const displays = screen.getAllDisplays()
    return displays.map((display, index) => ({
      id: index,
      name: `Monitor ${index + 1}`,
      width: display.bounds.width,
      height: display.bounds.height,
      x: display.bounds.x,
      y: display.bounds.y,
      primary: display.bounds.x === 0 && display.bounds.y === 0,
    }))
  } catch (error) {
    console.error('Failed to get monitors:', error)
    throw error
  }
})

// Which GPU makers this PC has, so settings and exports only offer encoders that can exist here
let gpuVendors: Promise<GpuVendor[]> | null = null
const getGpuVendors = (): Promise<GpuVendor[]> =>
  (gpuVendors ??= app.getGPUInfo('basic').then(gpuVendorsFromInfo, error => {
    console.warn('Could not detect GPUs:', error)
    return []
  }))
ipcMain.handle('system:getGpuVendors', getGpuVendors)

ipcMain.handle('system:getCaptureWindows', async () => {
  const { backendPath } = getBackendPaths()
  const { stdout } = await execFileAsync(backendPath, ['--list-windows'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  return JSON.parse(stdout)
})

const readAudioDevices = audioDeviceReader(async () => {
  const { backendPath } = getBackendPaths()
  if (!existsSync(backendPath))
    throw new Error('Backend executable not found for audio device enumeration')
  const { stdout } = await execFileAsync(backendPath, ['--list-audio-devices'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  return stdout
})

ipcMain.handle('audio:getDevices', async (_, type: 'output' | 'input') => {
  try {
    return await readAudioDevices(type)
  } catch (error) {
    console.error('Failed to get audio devices:', error)
    return []
  }
})

ipcMain.handle('audio:getApps', async () => {
  const empty = {
    loopbackSupported: false,
    runningApps: [],
    installedApps: [],
    catalogApps: [],
    installedGames: [],
  }
  try {
    const { backendPath } = getBackendPaths()
    if (!existsSync(backendPath)) {
      console.warn('Backend executable not found for audio apps discovery')
      return empty
    }
    const { stdout } = await execFileAsync(backendPath, ['--list-audio-apps'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    })
    return JSON.parse(stdout)
  } catch (error) {
    console.error('Failed to discover audio apps:', error)
    return empty
  }
})

// Get list of clips
// Windows lets one process open about 8,000 files at a time.
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index])
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return results
}

ipcMain.handle('clips:getList', async () => {
  try {
    const clipsDir = getClipsPath()
    if (!existsSync(clipsDir)) {
      await mkdir(clipsDir, { recursive: true })
    }
    // Reconcile after externally restored settings as well as changes in the UI.
    startClipsWatcher(clipsDir)

    // Ensure clips-metadata directory exists
    const metadataDir = join(clipsDir, 'clips-metadata')
    if (!existsSync(metadataDir)) {
      await mkdir(metadataDir, { recursive: true })
    }

    const gameAliasMap = await ensureGameAliasMapLoaded()
    const pendingMetadataUpdates: Array<{
      metadataPath: string
      metadata: Record<string, unknown>
    }> = []
    let migratedGameTags = 0

    const [files, metadataFiles] = await Promise.all([
      readdir(clipsDir),
      readdir(metadataDir).then(names => new Set(names.map(name => name.toLowerCase()))),
      videoMetadataCache.load(),
    ])
    const clips = await mapLimited(
      files.filter(file => file.endsWith('.mp4')),
      64,
      async filename => {
        const clipId = filename.slice(0, -4)
        if (!isSafeClipId(clipId)) return null
        const filePath = join(clipsDir, filename)
        const stats = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
          // Deleted between listing the folder and reading it: leave out that one clip.
          if (error.code === 'ENOENT') return null
          throw error
        })
        if (!stats || !stats.isFile()) return null
        const metadataPath = join(metadataDir, `${clipId}.json`)

        let metadata: Record<string, unknown> | null = null
        try {
          if (metadataFiles.has(`${clipId}.json`.toLowerCase())) {
            const content = await readFile(metadataPath, 'utf-8')
            const parsed = JSON.parse(content)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const normalized = normalizeGameTagInMetadata(
                parsed as Record<string, unknown>,
                gameAliasMap
              )
              metadata = normalized.metadata

              if (normalized.changed && metadata) {
                pendingMetadataUpdates.push({ metadataPath, metadata })
              }
            }
          }
        } catch (e) {
          console.error('Failed to read metadata:', e)
        }

        return {
          id: clipId,
          filename,
          path: filePath,
          size: stats.size,
          createdAt: stats.birthtime.toISOString(),
          modifiedAt: stats.mtime.toISOString(),
          metadata,
          video: videoMetadataCache.peek(filePath, stats),
        }
      }
    )

    if (pendingMetadataUpdates.length > 0) {
      try {
        await ensureLibraryFolder(metadataDir)
        for (const update of pendingMetadataUpdates) {
          try {
            const info = await existingFile(update.metadataPath)
            if (info && (!info.isFile() || info.nlink > 1)) {
              throw new Error('Invalid metadata target.')
            }
            await writeFile(update.metadataPath, JSON.stringify(update.metadata, null, 2), 'utf-8')
            migratedGameTags += 1
          } catch (error) {
            console.error('Failed to write migrated metadata:', error)
          }
        }
      } catch (error) {
        console.error('Failed to ensure metadata folder for game-tag migration:', error)
      }
    }

    if (migratedGameTags > 0) {
      console.log(`[METADATA] Migrated ${migratedGameTags} game tags to canonical names`)
    }

    // ISO timestamps sort as text, without parsing two dates per comparison.
    return clips
      .filter(clip => clip !== null)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  } catch (error) {
    console.error('Failed to get clips list:', error)
    throw error
  }
})

// The library asks this regularly, to notice clips that were added or removed behind its back.
ipcMain.handle('clips:getPaths', async () => {
  const clipsDir = getClipsPath()
  startClipsWatcher(clipsDir)
  const files = await readdir(clipsDir)
  return files.filter(file => file.endsWith('.mp4')).map(file => join(clipsDir, file))
})

// A new or edited clip can be refreshed without rereading the whole library.
ipcMain.handle('clips:get', async (_, clipId: string) => {
  const path = ensureSafeClipVideoPath(clipId)
  try {
    const stats = await recordingStats(path)
    let metadata: Record<string, unknown> | null = null
    try {
      metadata = JSON.parse(await readFile(ensureSafeClipMetadataPath(clipId), 'utf-8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn('Could not read clip metadata:', error)
    }
    return {
      id: clipId,
      filename: basename(path),
      path,
      size: stats.size,
      createdAt: stats.birthtime.toISOString(),
      modifiedAt: stats.mtime.toISOString(),
      metadata,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
})

const deletingClips = new Set<string>()
const trimmingClips = new Set<string>()
const activeExportPaths = new Set<string>()
const pendingMetadataSaves = new Map<string, Promise<boolean>>()
let exportCleanupInFlight: Promise<{
  deletedCount: number
  freedBytes: number
  errors: string[]
}> | null = null
let exportCleanupTimer: ReturnType<typeof setInterval> | null = null

async function runExportAutoDelete(settingsOverride?: {
  output_path: string
  export: { auto_delete_enabled: boolean; auto_delete_days: number }
}) {
  const run = async () => {
    if (isQuitting) return { deletedCount: 0, freedBytes: 0, errors: [] }
    const currentSettings = settingsOverride ?? (await readNormalizedSettings())
    if (!currentSettings.export.auto_delete_enabled) {
      return { deletedCount: 0, freedBytes: 0, errors: [] }
    }
    const isProtected = async (candidatePaths: readonly string[]) => {
      const normalized = new Set(candidatePaths.map(p => resolve(p).toLowerCase()))
      for (const active of activeExportPaths) {
        if (normalized.has(active)) return true
      }
      const previewPath = exportPreview?.filePath
      if (previewPath) {
        const resolvedPreview = resolve(previewPath).toLowerCase()
        if (normalized.has(resolvedPreview)) return true
        const canonicalPreview = await fsRealpath(previewPath).catch(() => null)
        if (canonicalPreview && normalized.has(canonicalPreview.toLowerCase())) return true
      }
      return false
    }
    return await cleanupExpiredExports(
      currentSettings.output_path,
      currentSettings.export.auto_delete_days,
      {
        isProtected,
        isQuitting: () => isQuitting,
      }
    )
  }
  const next = (exportCleanupInFlight ?? Promise.resolve()).catch(() => {}).then(run)
  exportCleanupInFlight = next
  try {
    return await next
  } finally {
    if (exportCleanupInFlight === next) exportCleanupInFlight = null
  }
}

async function saveClipMetadata(clipId: string, metadata: unknown): Promise<boolean> {
  try {
    console.log('[METADATA] Saving metadata for clip:', clipId)
    const metadataDir = join(getClipsPath(), 'clips-metadata')
    await ensureLibraryFolder(metadataDir)
    const metadataPath = ensureSafeClipMetadataPath(clipId)
    const targetInfo = await existingFile(metadataPath)
    if (targetInfo && (!targetInfo.isFile() || targetInfo.nlink > 1)) {
      throw new Error('Invalid metadata target.')
    }
    const gameAliasMap = await ensureGameAliasMapLoaded()

    let metadataToSave: unknown = metadata
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const normalized = normalizeGameTagInMetadata(
        { ...(metadata as Record<string, unknown>) },
        gameAliasMap
      )
      metadataToSave = normalized.metadata
    }

    const videoInfo = await existingFile(ensureSafeClipVideoPath(clipId))
    if (!videoInfo) return false
    if (!videoInfo.isFile()) throw new Error('Expected a regular recording file.')
    await writeFile(metadataPath, JSON.stringify(metadataToSave, null, 2), 'utf-8')
    console.log('[METADATA] Saved to:', metadataPath)
    return true
  } catch (error) {
    console.error('[METADATA] Failed to save:', error)
    throw error
  }
}

// Serialize autosaves and let deletion wait for any writes already in progress.
ipcMain.handle('clips:saveMetadata', (_, clipId: string, metadata: unknown) => {
  if (deletingClips.has(clipId) || trimmingClips.has(clipId)) return false
  const job = (pendingMetadataSaves.get(clipId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => saveClipMetadata(clipId, metadata))
    .finally(() => {
      if (pendingMetadataSaves.get(clipId) === job) pendingMetadataSaves.delete(clipId)
    })
  pendingMetadataSaves.set(clipId, job)
  return job
})

// Delete clip after readers have released the file.
ipcMain.handle('clips:delete', async (_, clipId: string) => {
  const videoPath = ensureSafeClipVideoPath(clipId)
  if (deletingClips.has(clipId) || trimmingClips.has(clipId)) {
    throw new Error('Clip is currently being modified or deleted.')
  }
  deletingClips.add(clipId)
  try {
    const existingVideo = await existingFile(videoPath)
    if (existingVideo && !existingVideo.isFile()) {
      throw new Error('Expected a regular recording file.')
    }
    audioExtractionControllers.get(clipId)?.abort()
    await Promise.allSettled([
      thumbnailQueue.runningFor(clipId),
      activeAudioExtractions.get(clipId),
      pendingMetadataSaves.get(clipId),
    ])
    await removeFileWithRetry(videoPath)
    // Cache cleanup must not turn a successful video deletion into a reported failure.
    const cleanup = await Promise.allSettled(
      [
        ensureSafeClipMetadataPath(clipId),
        ...(await getClipThumbnailPathsForDelete(clipId)),
        ...getAllClipAudioCachePaths(clipId),
      ].map(removeFileWithRetry)
    )
    cleanup.forEach(result => {
      if (result.status === 'rejected')
        console.warn('Deleted clip; cache cleanup failed:', result.reason)
    })
    return { success: true }
  } finally {
    deletingClips.delete(clipId)
  }
})

// Load editor state
ipcMain.handle('editor:loadState', async (_, clipId: string) => {
  try {
    const statePath = ensureSafeClipMetadataPath(clipId)

    if (!existsSync(statePath)) {
      return null
    }

    const content = await readFile(statePath, 'utf-8')
    console.log(`[Editor] Loaded state for clip ${clipId}`)
    const parsed = JSON.parse(content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return parsed
    }

    const gameAliasMap = await ensureGameAliasMapLoaded()
    const normalized = normalizeGameTagInMetadata(parsed as Record<string, unknown>, gameAliasMap)

    if (normalized.changed && normalized.metadata) {
      await writeFile(statePath, JSON.stringify(normalized.metadata, null, 2), 'utf-8')
    }

    return normalized.metadata
  } catch (error) {
    console.error('Failed to load editor state:', error)
    return null
  }
})

// Open clips folder in file explorer
ipcMain.handle('system:openFolder', async () => {
  const clipsPath = getClipsPath()
  try {
    // Create the folder if it doesn't exist
    if (!existsSync(clipsPath)) {
      await mkdir(clipsPath, { recursive: true })
      console.log('[Main] Created clips folder:', clipsPath)
    }
    await shell.openPath(clipsPath)
  } catch (error) {
    console.error('[Main] Failed to open clips folder:', error)
    throw error
  }
})

// Show folder picker dialog
ipcMain.handle('dialog:openFolder', async () => {
  if (!mainWindow) return { canceled: true }
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Select Clips Folder',
  })
  return result
})

// Show executable picker dialog (for adding custom apps or games)
ipcMain.handle('dialog:openExecutable', async () => {
  if (!mainWindow) return { canceled: true, filePaths: [] }
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    title: 'Select Application (.exe)',
    filters: [{ name: 'Windows Applications', extensions: ['exe'] }],
  })
  return result
})

// Get all existing thumbnails (for instant library loading), by clip and by the cut they show
ipcMain.handle('clips:getExistingThumbnails', async () => {
  try {
    if (!existsSync(thumbnailsPath)) {
      return {}
    }

    const files = await readdir(thumbnailsPath)
    const thumbnails: { [clipId: string]: { [cutMs: number]: string } } = {}

    for (const file of files) {
      const picture = parsePictureFile(file)
      if (!picture) continue
      thumbnails[picture.clipId] ??= {}
      thumbnails[picture.clipId][picture.cutMs] = `clipvault://thumb/${encodeURIComponent(file)}`
    }

    console.log(`[Thumbnails] Found ${Object.keys(thumbnails).length} existing thumbnails`)
    return thumbnails
  } catch (error) {
    console.error('[Thumbnails] Error getting existing thumbnails:', error)
    return {}
  }
})

// Games and the rest of the PC come first; ffmpeg can take what is left.
function runBelowOthers(command: ffmpeg.FfmpegCommand): void {
  const { pid } = (command as unknown as { ffmpegProc: ChildProcess }).ffmpegProc
  try {
    if (pid) setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL)
  } catch (error) {
    console.warn('Could not lower the priority of ffmpeg:', error)
  }
}

const thumbnailQueue = new ThumbnailQueue()

function generateClipThumbnail(
  clipId: string,
  videoPath: string,
  cutMs = 0,
  requested = false,
  forceRefresh = false
): Promise<string> {
  const thumbnailPath = ensureSafeClipThumbnailPath(clipId, cutMs)
  const expectedVideoPath = ensureSafeClipVideoPath(clipId)
  let validatedVideoPath: string
  try {
    validatedVideoPath = recordingPath(getClipsPath(), videoPath)
  } catch (error) {
    return Promise.reject(error)
  }
  if (validatedVideoPath.toLowerCase() !== resolve(expectedVideoPath).toLowerCase()) {
    return Promise.reject(new Error('Thumbnail path does not match the clip.'))
  }
  const make = async () => {
    if (deletingClips.has(clipId)) throw new Error('Clip is being deleted.')
    if (trimmingClips.has(clipId)) throw new Error('Clip is being trimmed.')
    try {
      await recordingStats(expectedVideoPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Clip no longer exists.')
      }
      throw error
    }
    const url = 'clipvault://thumb/' + encodeURIComponent(basename(thumbnailPath))
    if (!forceRefresh && existsSync(thumbnailPath)) return url
    await mkdir(thumbnailsPath, { recursive: true })
    // The recorder can be making the same thumbnail, so only ever show finished files.
    const partialPath = `${thumbnailPath}.partial`
    // Up to four seconds of video have to be decoded to reach a cut. Leaving out the frames that
    // no other frame needs halves that, and lands at most two frames behind the cut.
    const seek =
      cutMs > 0
        ? ['-ss', (cutMs / 1000).toFixed(3), '-skip_frame', 'noref', '-threads', '2']
        : ['-ss', '0.5', '-threads', '1']
    try {
      await new Promise<void>((resolve, reject) => {
        const command = ffmpeg(expectedVideoPath)
          .inputOptions(seek)
          .outputOptions([
            '-vframes',
            '1',
            '-q:v',
            '5',
            '-threads',
            '1',
            '-filter_threads',
            '1',
            '-vf',
            'scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2',
            '-f',
            'mjpeg',
          ])
          .output(partialPath)
        command
          .on('start', () => runBelowOthers(command))
          .on('end', () => resolve())
          .on('error', reject)
          .run()
      })
      await rename(partialPath, thumbnailPath)
      pictureListing = null // It has one more picture now.
      return url
    } catch (error) {
      await removeFileWithRetry(partialPath).catch(() => {})
      if (!forceRefresh && existsSync(thumbnailPath)) return url
      throw error
    }
  }
  return thumbnailQueue.enqueue(clipId, thumbnailPath, requested, make, forceRefresh)
}

ipcMain.handle(
  'clips:generateThumbnail',
  (_, clipId: string, videoPath: string, cutMs: unknown, visible = true, forceRefresh = false) =>
    generateClipThumbnail(
      clipId,
      videoPath,
      Number.isSafeInteger(cutMs) ? Number(cutMs) : 0,
      visible,
      forceRefresh
    )
)

// Get video file URL for loading in video element
ipcMain.handle('video:getFileUrl', async (_, filename: string) => {
  try {
    const filePath = mp4Path(getClipsPath(), filename)
    await recordingStats(filePath)

    // Return the file:// URL which the renderer can use directly
    // Note: webSecurity is disabled in the window, so file:// URLs work
    const fileUrl = pathToFileURL(filePath).href
    console.log('Returning video file URL:', fileUrl)

    return { success: true, url: fileUrl, path: filePath }
  } catch (error) {
    console.error('Error getting video file URL:', error)
    return { success: false, error: String(error) }
  }
})

// Get video metadata (duration, resolution, etc.)
const probeVideo = (videoPath: string): Promise<VideoMetadata> =>
  new Promise((resolve, reject) => {
    ffmpeg.ffprobe(videoPath, (err, metadata) => {
      if (err) {
        reject(err)
        return
      }

      const videoStream = metadata.streams.find(s => s.codec_type === 'video')
      const audioStreams = metadata.streams.filter(s => s.codec_type === 'audio')

      resolve({
        duration: metadata.format.duration || 0,
        width: videoStream?.width || 0,
        height: videoStream?.height || 0,
        fps: parseFps(
          typeof videoStream?.r_frame_rate === 'string' ? videoStream.r_frame_rate : undefined
        ),
        bitrate: metadata.format.bit_rate || 0,
        size: metadata.format.size || 0,
        format: metadata.format.format_name || '',
        videoCodec: videoStream?.codec_name || '',
        audioTracks: audioStreams.length,
        audioCodecs: audioStreams.map(s => s.codec_name || ''),
      })
    })
  })

const videoMetadataCache = new VideoMetadataCache(
  join(app.getPath('userData'), 'video-metadata.json'),
  // Our own recordings can be read directly. ffprobe costs a 200 MB process for the same answer.
  async videoPath => (await readMp4Info(videoPath)) ?? (await probeVideo(videoPath))
)

ipcMain.handle('clips:getVideoMetadata', async (_, videoPath: string) => {
  try {
    const path = recordingPath(getClipsPath(), videoPath)
    return await videoMetadataCache.get(path, () => recordingStats(path))
  } catch (error) {
    console.error('Failed to get video metadata:', error)
    throw error
  }
})

// Fill missing thumbnails without delaying already-cached clips, newest clips first.
async function preGenerateThumbnails(clipsDir: string, files: string[]) {
  try {
    if (isQuitting) return
    const metadataDir = join(clipsDir, 'clips-metadata')
    const [pictures, metadata] = await Promise.all([
      readdir(thumbnailsPath).catch(() => [] as string[]),
      readdir(metadataDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return [] as string[]
      }),
    ])
    if (isQuitting) return
    const existing = new Set(pictures.map(file => file.toLowerCase()))
    const names = new Set(metadata.map(file => file.toLowerCase()))
    const ids = files
      .filter(file => file.endsWith('.mp4'))
      .reverse()
      .map(file => file.slice(0, -4))
      .filter(isSafeClipId)
    const cuts = new Map(
      await mapLimited(ids, 64, async clipId => {
        if (isQuitting || !names.has(clipId.toLowerCase() + '.json')) return [clipId, 0] as const
        const path = ensureSafeClipScopedPath(metadataDir, clipId, '.json')
        const data = await readFile(path, 'utf-8')
          .then(content => JSON.parse(content) as unknown)
          .catch(() => null)
        return [clipId, pictureCutMs(data)] as const
      })
    )
    // Pictures of cuts that were moved since.
    for (const file of pictures) {
      if (isQuitting) return
      const picture = parsePictureFile(file)
      if (!picture?.cutMs || (cuts.get(picture.clipId) ?? picture.cutMs) === picture.cutMs) continue
      await removeFileWithRetry(join(thumbnailsPath, file)).catch(() => {})
    }
    for (const [clipId, cutMs] of cuts) {
      if (isQuitting) return
      // The queue worker rechecks the disk if a visible card filled a gap since the listing.
      if (existing.has(pictureFile(clipId, cutMs).toLowerCase()) || deletingClips.has(clipId))
        continue
      await generateClipThumbnail(clipId, join(clipsDir, `${clipId}.mp4`), cutMs).catch(error =>
        logThumbnail('Pre-generation failed: ' + clipId + ': ' + error)
      )
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  } catch (error) {
    logThumbnail(`Pre-generation error: ${String(error)}`)
  }
}

// Watch clips folder for new files and generate thumbnails instantly
// This is the KEY to fast library loading - thumbnails are ready before you open the Library
let clipsWatcher: ClipsWatcher | null = null
let watchedClipsPath: string | null = null

function startClipsWatcher(directory = getClipsPath()) {
  const clipsDir = resolve(directory)
  if (clipsWatcher && watchedClipsPath === clipsDir) return
  stopClipsWatcher()

  console.log(`[ClipsWatcher] Watching for new clips in: ${clipsDir}`)
  logThumbnail(`Starting clips watcher on: ${clipsDir}`)

  // Keep ownership through errors so a folder switch or quit cancels recovery.
  clipsWatcher = new ClipsWatcher(clipsDir, {
    onAdd: async filename => {
      const filePath = join(clipsDir, filename)
      if (!suppressFileWatcher) {
        sendToMain('clips:new', { filename, path: filePath })
      }

      try {
        await generateClipThumbnail(filename.slice(0, -4), filePath)
      } catch (error) {
        logThumbnail(`Thumbnail failed: ${filename}: ${String(error)}`)
      }
    },
    onRemove: filename => {
      if (suppressFileWatcher) return
      sendToMain('clips:removed', { filename })
    },
    onError: error => {
      console.error('[ClipsWatcher] Error:', error)
      logThumbnail(`[Watcher] Error: ${error}`)
    },
  })
  watchedClipsPath = clipsDir
}

function stopClipsWatcher() {
  if (clipsWatcher) {
    clipsWatcher.close()
    clipsWatcher = null
    watchedClipsPath = null
    console.log('[ClipsWatcher] Stopped')
  }
}

const parseFps = (rateString: string | undefined): number => {
  if (!rateString) {
    return 0
  }

  const value = rateString.trim()
  if (!value) {
    return 0
  }

  if (value.includes('/')) {
    const [numeratorRaw, denominatorRaw] = value.split('/', 2)
    const numerator = Number(numeratorRaw)
    const denominator = Number(denominatorRaw)

    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
      return 0
    }

    return numerator / denominator
  }

  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const renderHtmlTemplate = (template: string, replacements: Record<string, string>): string => {
  let rendered = template

  for (const [placeholder, value] of Object.entries(replacements)) {
    rendered = rendered.split(`{{${placeholder}}}`).join(value)
  }

  return rendered
}

const isPathWithinRoot = (rootPath: string, candidatePath: string): boolean => {
  const relativePath = relative(resolve(rootPath), resolve(candidatePath))
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))
}

const validateExportSharePath = async (
  candidatePath: string
): Promise<{ valid: true; filePath: string } | { valid: false; error: string }> => {
  if (!candidatePath || typeof candidatePath !== 'string') {
    return { valid: false, error: 'Missing share file path.' }
  }

  const exportedClipsRoot = resolve(getClipsPath(), 'exported-clips')
  let canonicalExportedClipsRoot: string
  try {
    if (!(await lstat(exportedClipsRoot)).isDirectory()) throw new Error('Invalid export folder.')
    canonicalExportedClipsRoot = await fsRealpath(exportedClipsRoot)
  } catch {
    return {
      valid: false,
      error: 'Exported clips directory is unavailable.',
    }
  }

  // The preview revalidates the canonical path, even when the library is under a junction.
  let resolvedPath: string
  try {
    const root =
      relative(exportedClipsRoot, dirname(candidatePath)) === ''
        ? exportedClipsRoot
        : canonicalExportedClipsRoot
    resolvedPath = recordingPath(root, candidatePath)
  } catch {
    return { valid: false, error: 'Invalid export path.' }
  }

  let canonicalCandidatePath: string
  try {
    if ((await recordingStats(resolvedPath)).nlink > 1) throw new Error('Invalid export link.')
    canonicalCandidatePath = await fsRealpath(resolvedPath)
  } catch {
    return {
      valid: false,
      error: 'Export file path could not be resolved.',
    }
  }

  if (!isPathWithinRoot(canonicalExportedClipsRoot, canonicalCandidatePath)) {
    return {
      valid: false,
      error: 'Invalid share path. Only files in exported-clips can be shared.',
    }
  }

  if (!isSafeProtocolFilename(basename(canonicalCandidatePath), '.mp4')) {
    return {
      valid: false,
      error: 'Only MP4 exports can be shared.',
    }
  }

  return {
    valid: true,
    filePath: canonicalCandidatePath,
  }
}

// Keep reference to export preview window
let exportPreview: { window: BrowserWindow; filePath: string } | null = null
let exportPreviewCreationQueue: Promise<void> = Promise.resolve()

// Create export preview window
async function createExportPreviewWindow(filePath: string) {
  const pathValidation = await validateExportSharePath(filePath)
  if (!pathValidation.valid) {
    throw new Error(pathValidation.error)
  }

  const safeFilePath = pathValidation.filePath

  if (exportPreview && !exportPreview.window.isDestroyed()) exportPreview.window.close()

  const preview = new BrowserWindow({
    width: 980,
    height: 760,
    alwaysOnTop: true,
    modal: false,
    resizable: true,
    title: 'Export Complete',
    backgroundColor: '#1a1a1a',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: join(__dirname, 'exportPreviewPreload.js'),
    },
  })

  exportPreview = { window: preview, filePath: safeFilePath }
  restrictNavigation(preview)
  preview.setMenu(null)
  preview.webContents.on('render-process-gone', () => preview.close())
  preview.on('closed', () => {
    if (exportPreview?.window === preview) exportPreview = null
  })

  const htmlContent = renderHtmlTemplate(exportPreviewTemplate, {
    VIDEO_URL: 'clipvault://exported/' + encodeURIComponent(basename(safeFilePath)),
  })
  await preview.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlContent))
}

// Preview actions are separate from the editor's IPC and never accept a renderer-supplied path.
function registerPreviewAction(
  channel: string,
  action: (filePath: string, sender: Electron.WebContents) => boolean | Promise<boolean>
) {
  registerHandler(channel, async event => {
    const preview = exportPreview
    if (
      !preview ||
      preview.window.isDestroyed() ||
      event.sender !== preview.window.webContents ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return false
    }

    const result = await validateExportSharePath(preview.filePath)
    if (!result.valid || preview !== exportPreview || result.filePath !== preview.filePath)
      return false
    return action(result.filePath, event.sender)
  })
}

registerPreviewAction('export:copyPath', filePath => {
  clipboard.writeText(filePath)
  return true
})

registerPreviewAction('export:startDrag', (filePath, sender) => {
  const icon = existsSync(dragIconPath)
    ? nativeImage.createFromPath(dragIconPath)
    : nativeImage.createEmpty()
  sender.startDrag({ file: filePath, icon })
  return true
})

registerPreviewAction('export:openFolder', async filePath => {
  return (await shell.openPath(dirname(filePath))) === ''
})

// IPC handler to show export preview
ipcMain.handle('export:showPreview', async (_, filePath: string) => {
  try {
    exportPreviewCreationQueue = exportPreviewCreationQueue
      .catch(() => {
        // Keep queue alive after failures
      })
      .then(async () => {
        await createExportPreviewWindow(filePath)
      })

    await exportPreviewCreationQueue
    return { success: true }
  } catch (error) {
    return { success: false, error: String(error) }
  }
})

type ExtractAudioTracksOptions = {
  forceReextract?: boolean
  trackIndices?: number[]
}

const RECENTLY_WRITTEN_MS = 10_000

const waitForStableFileSize = async (
  filePath: string,
  attempts = 6,
  delayMs = 250
): Promise<void> => {
  let previousSize = -1

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const fileStats = await stat(filePath)
    if (fileStats.size === previousSize) {
      return
    }

    previousSize = fileStats.size
    if (attempt < attempts - 1) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

// Track extraction jobs so deletion waits for FFmpeg to close its input.
type ExtractedAudio = {
  track1?: string
  track2?: string
  tracks?: Record<number, string>
  trackCount?: number
  error?: string
}
const activeAudioExtractions = new Map<string, Promise<ExtractedAudio>>()
const audioExtractionControllers = new Map<string, AbortController>()
let audioExtractionQueue: Promise<unknown> = Promise.resolve()
async function extractAudioTracks(
  clipId: string,
  videoPath: string,
  options: ExtractAudioTracksOptions | undefined,
  signal: AbortSignal
): Promise<ExtractedAudio> {
  try {
    signal.throwIfAborted()
    const forceReextract = options?.forceReextract === true
    const requestedIndices = Array.isArray(options?.trackIndices)
      ? Array.from(
          new Set(options.trackIndices.filter(n => Number.isInteger(n) && n >= 1 && n <= 6))
        ).sort((a, b) => a - b)
      : null

    if (typeof videoPath !== 'string' || !videoPath.trim()) {
      throw new Error('Invalid video path provided for audio extraction.')
    }

    const clipsRoot = resolve(getClipsPath())
    const resolvedVideoPath = resolve(videoPath)

    let canonicalClipsRoot: string
    let canonicalVideoPath: string

    try {
      canonicalClipsRoot = await fsRealpath(clipsRoot)
      canonicalVideoPath = await fsRealpath(resolvedVideoPath)
    } catch {
      throw new Error('Audio extraction path could not be resolved.')
    }

    if (!isPathWithinRoot(canonicalClipsRoot, canonicalVideoPath)) {
      throw new Error('Audio extraction rejected for unauthorized path.')
    }

    const videoStats = await stat(canonicalVideoPath)
    if (!videoStats.isFile()) {
      throw new Error('Audio extraction source must be a file.')
    }

    let canonicalExpectedVideoPath: string
    try {
      canonicalExpectedVideoPath = await fsRealpath(ensureSafeClipVideoPath(clipId))
    } catch {
      throw new Error(
        'Audio extraction rejected because the clip ID does not match an existing clip.'
      )
    }

    if (canonicalExpectedVideoPath.toLowerCase() !== canonicalVideoPath.toLowerCase()) {
      throw new Error(
        'Audio extraction rejected because the clip ID does not match the requested clip file.'
      )
    }

    // Ensure audio cache directory exists
    const audioCachePath = join(thumbnailsPath, 'audio')
    if (!existsSync(audioCachePath)) {
      await mkdir(audioCachePath, { recursive: true })
    }

    const results: ExtractedAudio = { tracks: {} }
    // Chromium can retain the old media response after a damaged cache is rebuilt
    // or a clip is trimmed. Address the actual cache revision, including on reopen.
    const trackUrl = async (track: number, filePath: string): Promise<string> => {
      const revision = (await stat(filePath)).mtimeMs
      return `clipvault://audio/${encodeURIComponent(`${clipId}_track${track}.m4a`)}?v=${revision}`
    }

    const deleteIfExists = async (filePath: string): Promise<void> => {
      if (existsSync(filePath)) {
        await fsUnlinkAsync(filePath).catch(() => {})
      }
    }

    if (forceReextract) {
      const pathsToClear = requestedIndices
        ? requestedIndices.map(track => ensureSafeClipAudioCachePath(clipId, track))
        : getAllClipAudioCachePaths(clipId)
      await Promise.all(pathsToClear.map(deleteIfExists))
    }

    // Fast path: if specific tracks were requested and all of them are already cached on disk,
    // return immediately without spawning ffprobe.
    if (requestedIndices && !forceReextract) {
      const allCached = requestedIndices.every(track =>
        existsSync(ensureSafeClipAudioCachePath(clipId, track))
      )
      if (allCached) {
        for (const track of requestedIndices) {
          const url = await trackUrl(track, ensureSafeClipAudioCachePath(clipId, track))
          results.tracks![track] = url
          if (track === 1) results.track1 = url
          if (track === 2) results.track2 = url
        }
        return results
      }
    }

    // Only a clip that was written moments ago can still be growing.
    if (Date.now() - videoStats.mtimeMs < RECENTLY_WRITTEN_MS) {
      await waitForStableFileSize(canonicalVideoPath)
    }
    signal.throwIfAborted()
    const expectedVideoPath = ensureSafeClipVideoPath(clipId)
    const { audioCodecs } = await videoMetadataCache.get(expectedVideoPath, () =>
      stat(expectedVideoPath)
    )
    const maxTracks = Math.min(audioCodecs.length, 6)
    results.trackCount = maxTracks
    signal.throwIfAborted()

    const targetTracks = requestedIndices
      ? requestedIndices.filter(track => track >= 1 && track <= maxTracks)
      : Array.from({ length: maxTracks }, (_, idx) => idx + 1)

    // One pass over the file writes every missing track, instead of reading it once per track.
    const missing = targetTracks
      .map(track => ({ track, outputPath: ensureSafeClipAudioCachePath(clipId, track) }))
      .filter(({ outputPath }) => forceReextract || !existsSync(outputPath))
      .map(entry => ({
        ...entry,
        partialPath: entry.outputPath.replace(/\.m4a$/, '.partial.m4a'),
      }))

    if (missing.length > 0) {
      signal.throwIfAborted()
      try {
        await new Promise<void>((resolve, reject) => {
          const command = ffmpeg(canonicalVideoPath)
          for (const { track, partialPath } of missing) {
            const copy = audioCodecs[track - 1] === 'aac'
            command
              .output(partialPath)
              .outputOptions([
                `-map 0:a:${track - 1}`,
                '-vn',
                '-copyts',
                '-start_at_zero',
                ...(copy ? ['-c:a copy'] : ['-c:a aac', '-b:a 128k', '-threads 1']),
                '-movflags +faststart',
              ])
          }
          const abort = () => command.kill('SIGKILL')
          command.on('start', () => {
            if (signal.aborted) abort()
          })
          command
            .on('end', () => {
              signal.removeEventListener('abort', abort)
              resolve()
            })
            .on('error', err => {
              signal.removeEventListener('abort', abort)
              reject(err)
            })
          signal.addEventListener('abort', abort, { once: true })
          command.run()
        })
        signal.throwIfAborted()
        for (const { outputPath, partialPath } of missing) {
          await deleteIfExists(outputPath)
          await rename(partialPath, outputPath)
        }
      } finally {
        await Promise.all(missing.map(({ partialPath }) => deleteIfExists(partialPath)))
      }
    }

    for (const track of targetTracks) {
      const cachePath = ensureSafeClipAudioCachePath(clipId, track)
      const url = await trackUrl(track, cachePath)
      results.tracks![track] = url
      if (track === 1) results.track1 = url
      if (track === 2) results.track2 = url
    }

    return results
  } catch (error) {
    if (signal.aborted) return { error: 'Audio preparation cancelled.' }
    console.error('Failed to extract audio tracks:', error)
    return { error: String(error) }
  }
}
ipcMain.handle(
  'audio:extractTracks',
  (_, clipId: string, videoPath: string, options?: ExtractAudioTracksOptions) => {
    if (deletingClips.has(clipId) || trimmingClips.has(clipId)) {
      return { error: 'Clip is being modified or deleted.' }
    }
    try {
      const expectedVideoPath = ensureSafeClipVideoPath(clipId)
      const safeVideoPath = recordingPath(getClipsPath(), videoPath)
      if (safeVideoPath.toLowerCase() !== resolve(expectedVideoPath).toLowerCase()) {
        return { error: 'Audio extraction rejected because the clip ID does not match the file.' }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
    const hasSpecificIndices =
      Array.isArray(options?.trackIndices) && options.trackIndices.length > 0
    const existing = activeAudioExtractions.get(clipId)
    if (
      !hasSpecificIndices &&
      !options?.forceReextract &&
      existing &&
      !audioExtractionControllers.get(clipId)?.signal.aborted
    ) {
      return existing
    }
    const controller = new AbortController()
    const job = audioExtractionQueue
      .catch(() => {})
      .then(() => extractAudioTracks(clipId, videoPath, options, controller.signal))
      .finally(() => {
        if (activeAudioExtractions.get(clipId) === job) {
          activeAudioExtractions.delete(clipId)
          audioExtractionControllers.delete(clipId)
        }
      })
    audioExtractionQueue = job
    audioExtractionControllers.set(clipId, controller)
    activeAudioExtractions.set(clipId, job)
    return job
  }
)
ipcMain.handle('audio:cancelExtraction', (_, clipId: string) => {
  audioExtractionControllers.get(clipId)?.abort()
})

// Editor track sliders boost up to 500%.
const MAX_EXPORT_TRACK_GAIN = 5

// Export clip with trim and audio track selection (supports 1..6 tracks)
ipcMain.handle(
  'editor:exportClip',
  async (
    _,
    params: {
      clipPath: string
      exportFilename: string
      trimStart: number
      trimEnd: number
      audioTrack1: boolean
      audioTrack2: boolean
      audioTrack1Volume?: number
      audioTrack2Volume?: number
      audioTracks?: Array<{ index: number; enabled: boolean; volume: number }>
      targetSizeMB?: number | 'original'
      exportCodec?: 'h264' | 'av1'
      exportFps?: number
      exportResolution?: string
    }
  ) => {
    try {
      const {
        clipPath: source,
        exportFilename,
        trimStart,
        trimEnd,
        audioTrack1,
        audioTrack2,
        audioTrack1Volume,
        audioTrack2Volume,
        audioTracks,
        targetSizeMB = 'original',
        exportCodec = 'av1',
        exportFps,
        exportResolution,
      } = params
      const duration = trimEnd - trimStart
      const vol1 = audioTrack1Volume ?? 1.0
      const vol2 = audioTrack2Volume ?? 1.0

      if (!Number.isFinite(trimStart) || !Number.isFinite(trimEnd) || duration <= 0) {
        throw new Error(`Invalid export range: ${trimStart} - ${trimEnd}`)
      }

      const root = getClipsPath()
      const clipPath = recordingPath(root, source)
      const exportedClipsPath = join(root, 'exported-clips')
      const outputPath = mp4Path(exportedClipsPath, exportFilename)
      const outputKey = resolve(outputPath).toLowerCase()
      const sourceStats = await recordingStats(clipPath)
      await ensureLibraryFolder(exportedClipsPath)
      if (activeExportPaths.has(outputKey) || (await existingFile(outputPath))) {
        throw new Error('Export already exists.')
      }
      activeExportPaths.add(outputKey)
      try {
        // Use the validated file stamp. A cache miss reads the MP4 index or falls back to ffprobe.
        const video = await videoMetadataCache
          .get(clipPath, async () => sourceStats)
          .catch(() => null)
        const probedStreamCount = video?.audioCodecs.length ?? 6
        const requestedShape: ExportShape = {
          height: Number(exportResolution?.split('x')[1]) || video?.height || 1080,
          fps: exportFps ?? (Math.round(video?.fps ?? 60) || 60),
        }

        const requestedAudioTracks: Array<{ streamIndex: number; volume: number }> =
          Array.isArray(audioTracks) && audioTracks.length > 0
            ? audioTracks
                .filter(
                  t =>
                    t.enabled &&
                    Number.isInteger(t.index) &&
                    t.index >= 1 &&
                    t.index <= probedStreamCount
                )
                .map(t => ({
                  streamIndex: t.index - 1,
                  volume: Number.isFinite(t.volume)
                    ? Math.max(0, Math.min(MAX_EXPORT_TRACK_GAIN, t.volume))
                    : 1.0,
                }))
                .filter(t => t.volume > 0)
            : [
                ...(audioTrack1 && probedStreamCount >= 1 && vol1 > 0
                  ? [{ streamIndex: 0, volume: Math.max(0, Math.min(MAX_EXPORT_TRACK_GAIN, vol1)) }]
                  : []),
                ...(audioTrack2 && probedStreamCount >= 2 && vol2 > 0
                  ? [{ streamIndex: 1, volume: Math.max(0, Math.min(MAX_EXPORT_TRACK_GAIN, vol2)) }]
                  : []),
              ]

        const hasAudio = requestedAudioTracks.length > 0
        const targetSizeBytes =
          typeof targetSizeMB === 'number' && targetSizeMB > 0
            ? Math.floor(targetSizeMB * 1024 * 1024)
            : null
        const useTargetSize = targetSizeBytes !== null

        // AV1 is offered for compressed sharing exports. Original mode remains a
        // stream copy so users never pay for an unexpected transcode.
        const outputVideoCodec: 'h264' | 'av1' =
          useTargetSize && exportCodec === 'av1' ? 'av1' : 'h264'
        const needsReencode = useTargetSize || !!exportFps || !!exportResolution
        const settings = await readNormalizedSettings()
        // null copies the recorded video without encoding it again
        const encoders: Array<ExportEncoder | null> = needsReencode
          ? exportEncoderChain(outputVideoCodec, await getGpuVendors(), settings.video.encoder)
          : [null]

        const removePartialOutput = async () => {
          if (existsSync(outputPath)) {
            await fsUnlinkAsync(outputPath)
          }
        }

        const threads = exportThreads(cpus().length)
        type ExportPass = {
          encoder: ExportEncoder | null
          bitrates: BitratePlan | null
          shape: ExportShape
          sample?: { start: number; length: number }
        }
        const runFfmpeg = ({ encoder, bitrates, shape, sample }: ExportPass, gpuDecode: boolean) =>
          new Promise<void>((resolve, reject) => {
            const command = ffmpeg(clipPath)
              .seekInput(sample?.start ?? trimStart)
              .inputOptions([
                ...(gpuDecode ? ['-hwaccel', 'd3d11va'] : []),
                '-threads',
                String(threads),
              ])
              .duration(sample?.length ?? duration)

            const videoFilters = exportVideoFilters(
              requestedShape,
              shape,
              exportResolution,
              exportFps
            )
            const hasVideoFilters = videoFilters.length > 0
            const needsMultiAudioMix = requestedAudioTracks.length >= 2

            // Configure video encoding
            if (encoder) {
              command.videoCodec(encoder.name)
              command.outputOptions(
                exportEncoderOptions(encoder, bitrates?.videoKbps ?? null, threads)
              )
            } else {
              command.videoCodec('copy')
            }

            // Map audio tracks — use filter_complex when mixing 2..6 tracks,
            // and merge video filters into it to avoid -vf + -filter_complex conflict.
            // Gentle alimiter prevents digital clipping when summing multiple tracks.
            if (needsMultiAudioMix) {
              const videoChain = hasVideoFilters ? `[0:v:0]${videoFilters.join(',')}[vout];` : ''
              const videoMap = hasVideoFilters ? '[vout]' : '0:v:0'
              const trackChains = requestedAudioTracks.map(
                (t, idx) => `[0:a:${t.streamIndex}]volume=${t.volume}[a${idx}]`
              )
              const mixInputs = requestedAudioTracks.map((_, idx) => `[a${idx}]`).join('')
              const audioChain = `${trackChains.join(';')};${mixInputs}amix=inputs=${requestedAudioTracks.length}:duration=longest:normalize=0,alimiter=limit=0.95:attack=5:release=50[aout]`
              command.outputOptions([
                '-filter_complex',
                `${videoChain}${audioChain}`,
                '-map',
                videoMap,
                '-map',
                '[aout]',
                '-c:a',
                'aac',
                '-b:a',
                `${bitrates?.audioKbps || 128}k`,
                '-ac',
                '2',
              ])
            } else {
              // Apply video filters via -vf (no conflict with -filter_complex)
              if (hasVideoFilters && needsReencode) {
                command.outputOptions(['-vf', videoFilters.join(',')])
              }

              if (requestedAudioTracks.length === 1) {
                const single = requestedAudioTracks[0]
                const needsVolumeFilter = Math.abs(single.volume - 1.0) > 0.001
                if (needsVolumeFilter) {
                  // A boosted track gets the same limiter as a mix so peaks don't hard clip.
                  const boostLimiter =
                    single.volume > 1 ? ',alimiter=limit=0.95:attack=5:release=50' : ''
                  command.outputOptions([
                    '-map 0:v:0',
                    `-map 0:a:${single.streamIndex}`,
                    '-filter:a:0',
                    `volume=${single.volume}${boostLimiter}`,
                  ])
                } else {
                  command.outputOptions(['-map 0:v:0', `-map 0:a:${single.streamIndex}`])
                }
                if (useTargetSize || needsVolumeFilter) {
                  command.outputOptions([
                    '-c:a',
                    'aac',
                    '-b:a',
                    `${bitrates?.audioKbps || 128}k`,
                    '-ac',
                    '2',
                  ])
                } else {
                  command.outputOptions(['-c:a', 'copy'])
                }
              } else {
                command.noAudio()
              }
            }

            // Put MP4 metadata at the beginning so Discord and local previews can
            // start playback before reading the whole file.
            command.outputOptions(['-movflags', '+faststart'])

            // A fluent-ffmpeg 'progress' listener silently starts another ffprobe per pass.
            // FFmpeg can report the output clock directly, including for trimmed stream copies.
            if (!sample) {
              command.outputOptions(['-progress', 'pipe:2', '-nostats'])
              command.on('stderr', line => {
                if (line.startsWith('out_time=')) {
                  sendToMain('export:progress', {
                    exportFilename,
                    percent: exportPercent(line.slice('out_time='.length), duration),
                  })
                }
              })
            }

            command
              .on('start', () => {
                runBelowOthers(command)
              })
              .on('end', () => {
                resolve()
              })
              .on('error', err => {
                console.error('Export error:', err)
                reject(err)
              })
              .save(outputPath)
          })

        // Neither another decoder nor another encoder helps a full disk
        const isDiskFull = (error: unknown) => /no space left/i.test(String(error))

        const runExport = createExportRunner(runFfmpeg, async error => {
          if (isDiskFull(error)) throw error
          console.warn('Export with GPU decoding failed; decoding on the CPU:', error)
          await removePartialOutput()
        })

        const encodedKbps = async (seconds: number, plan: BitratePlan) =>
          ((await stat(outputPath)).size * 8) / seconds / 1000 - plan.audioKbps

        // Whether this encoder can compress the clip as hard as planned, judged from three short
        // pieces of it, so a long export does not have to finish before finding out.
        const reachesBitrate = async (
          encoder: ExportEncoder,
          plan: BitratePlan,
          shape: ExportShape
        ): Promise<boolean> => {
          const length = 4
          let kbps = 0
          for (const position of [1 / 6, 1 / 2, 5 / 6]) {
            const start = trimStart + duration * position - length / 2
            await runExport({ encoder, bitrates: plan, shape, sample: { start, length } })
            kbps += (await encodedKbps(length, plan)) / 3
          }
          return !isAtFloor(plan.videoKbps, kbps)
        }

        // Exports with one encoder and returns the picture size used. For a size limit it corrects
        // the bitrate when the file is slightly over, and steps the picture down only when the
        // encoder cannot compress the current one hard enough.
        const exportWith = async (encoder: ExportEncoder | null): Promise<ExportShape> => {
          if (!encoder || targetSizeBytes === null) {
            await runExport({ encoder, bitrates: null, shape: requestedShape })
            return requestedShape
          }

          for (
            let shape: ExportShape | null = requestedShape;
            shape !== null;
            shape = stepDown(shape)
          ) {
            const plan = planBitrate(targetSizeBytes, duration, shape.fps, hasAudio)
            if (!plan) continue
            // Software encoders are slow and follow the bitrate closely, so only hardware is sampled
            if (encoder.vendor !== 'cpu' && duration > 40) {
              if (!(await reachesBitrate(encoder, plan, shape))) continue
            }

            for (let attempt = 1; attempt <= 3; attempt += 1) {
              await runExport({ encoder, bitrates: plan, shape })
              const { size } = await stat(outputPath)
              console.log(
                `${encoder.name} ${shape.height}p${shape.fps} at ${plan.videoKbps}kbps: ${size} of ${targetSizeBytes} bytes`
              )
              if (size <= targetSizeBytes) return shape
              if (isAtFloor(plan.videoKbps, await encodedKbps(duration, plan))) break
              plan.videoKbps = Math.floor(plan.videoKbps * ((targetSizeBytes * 0.97) / size))
            }
          }

          const limit = longestDuration(targetSizeBytes, hasAudio)
          throw new Error(
            duration > limit
              ? `This clip is too long for ${targetSizeMB} MB. Trim it to under ${limit < 60 ? `${limit} seconds` : `${Math.floor(limit / 60)} min ${limit % 60} s`} or choose a larger size.`
              : `This clip has too much detail for ${targetSizeMB} MB. Trim it or choose a larger size.`
          )
        }

        for (const [index, encoder] of encoders.entries()) {
          try {
            const shape = await exportWith(encoder)
            console.log(`Export complete using ${encoder?.name ?? 'stream copy'}`)
            const notices = []
            if (useTargetSize && encoder && encoder.codec !== exportCodec) {
              notices.push('Saved as H.264 because this PC could not encode AV1.')
            }
            if (shape !== requestedShape) {
              notices.push(
                `Saved at ${shape.height}p ${shape.fps} fps to fit ${targetSizeMB} MB. Trim the clip or choose a larger size to keep it sharper.`
              )
            }
            return { success: true, filePath: outputPath, notice: notices.join(' ') || undefined }
          } catch (error) {
            await removePartialOutput()
            if (index === encoders.length - 1 || isDiskFull(error)) throw error
            console.warn(`${encoder?.name} export failed; trying the next encoder:`, error)
          }
        }
        throw new Error('No export encoder is available')
      } finally {
        activeExportPaths.delete(outputKey)
      }
    } catch (error) {
      console.error('Failed to export clip:', error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
)

// Trim clip in place - lossless stream copy, replaces original file
ipcMain.handle(
  'editor:trimInPlace',
  async (_, params: { clipId: string; clipPath: string; trimStart: number; trimEnd: number }) => {
    const { clipId, clipPath, trimStart, trimEnd } = params
    const duration = trimEnd - trimStart

    if (!isSafeClipId(clipId)) {
      throw new Error(`Invalid clip ID: ${clipId}`)
    }
    if (
      !Number.isFinite(trimStart) ||
      !Number.isFinite(trimEnd) ||
      trimStart < 0 ||
      duration <= 0
    ) {
      throw new Error(`Invalid trim range: ${trimStart} - ${trimEnd}`)
    }

    const root = getClipsPath()
    const expectedClipPath = ensureSafeClipVideoPath(clipId)
    const safeClipPath = recordingPath(root, clipPath)
    if (safeClipPath.toLowerCase() !== resolve(expectedClipPath).toLowerCase()) {
      throw new Error('Clip path does not match the requested clip ID.')
    }
    await recordingStats(safeClipPath)

    if (deletingClips.has(clipId) || trimmingClips.has(clipId)) {
      throw new Error('Clip is currently being modified or deleted.')
    }

    const runToken = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    const tempPath = `${safeClipPath.slice(0, -4)}.trimming.${runToken}.mp4`
    const backupPath = `${safeClipPath}.${runToken}.bak`
    let backupCreated = false
    let swapped = false

    trimmingClips.add(clipId)
    try {
      audioExtractionControllers.get(clipId)?.abort()
      await Promise.allSettled([
        thumbnailQueue.runningFor(clipId),
        activeAudioExtractions.get(clipId),
        pendingMetadataSaves.get(clipId),
      ])

      // Step 1: FFmpeg stream copy to unique temp file
      await new Promise<void>((res, rej) => {
        ffmpeg(safeClipPath)
          .seekInput(trimStart)
          .duration(duration)
          .outputOptions(['-map 0', '-c copy', '-avoid_negative_ts make_zero'])
          .on('progress', progress => {
            if (mainWindow && progress.percent) {
              sendToMain('trim:progress', { percent: progress.percent })
            }
          })
          .on('end', () => res())
          .on('error', err => {
            console.error('Trim error:', err)
            rej(err)
          })
          .save(tempPath)
      })

      // Step 2: Verify temp file exists and has content
      const tempStat = await recordingStats(tempPath)
      if (tempStat.size === 0) {
        throw new Error('Trimmed file is empty')
      }

      // Ensure no thumbnail job holds the file open right before swapping.
      await Promise.allSettled([thumbnailQueue.runningFor(clipId)])

      // Step 3: Atomic swap via unique backup - rename original to .bak, rename temp to original
      // Suppress the clips watcher during rename to avoid spurious clips:removed/clips:new
      suppressFileWatcher = true
      try {
        await rename(safeClipPath, backupPath)
        backupCreated = true
        await rename(tempPath, safeClipPath)
        swapped = true
      } finally {
        suppressFileWatcher = false
      }

      // Post-swap: ffprobe, metadata reset, and cache cleanup are non-fatal and isolated.
      // A failed ffprobe must never prevent resetting stale trim markers on disk.
      let newDuration = duration
      const warnings: string[] = []

      // Step 4: ffprobe for actual new duration
      try {
        newDuration = await new Promise<number>((res, rej) => {
          ffmpeg.ffprobe(safeClipPath, (err, metadata) => {
            if (err) {
              rej(err)
              return
            }
            const probed = metadata?.format?.duration
            res(
              typeof probed === 'number' && Number.isFinite(probed) && probed > 0
                ? probed
                : duration
            )
          })
        })
      } catch (probeErr) {
        console.error(`[Main] Post-swap ffprobe failed for ${clipId}:`, probeErr)
        warnings.push(`Could not probe trimmed duration: ${probeErr}`)
      }

      // Step 5: Always reset trim markers and playhead so stale cuts cannot survive on reload
      try {
        const metadataDir = join(dirname(safeClipPath), 'clips-metadata')
        await ensureLibraryFolder(metadataDir)
        const metadataPath = ensureSafeClipScopedPath(metadataDir, clipId, '.json')
        const existingInfo = await existingFile(metadataPath)
        if (existingInfo && (!existingInfo.isFile() || existingInfo.nlink > 1)) {
          throw new Error('Invalid metadata target.')
        }
        if (existingInfo) {
          const existing: Record<string, unknown> = JSON.parse(
            await readFile(metadataPath, 'utf-8')
          )
          existing.trim = { start: 0, end: newDuration }
          existing.playheadPosition = 0
          existing.lastModified = new Date().toISOString()
          await writeFile(metadataPath, JSON.stringify(existing, null, 2), 'utf-8')
        }
      } catch (metaErr) {
        console.error(`[Main] Post-swap metadata update failed for ${clipId}:`, metaErr)
        warnings.push(`Metadata update failed: ${metaErr}`)
      }

      // Step 5b: Remove backup now that swap is complete
      if (backupCreated) {
        try {
          await fsUnlinkAsync(backupPath)
          backupCreated = false
        } catch {
          console.error(`[Main] Failed to remove backup: ${backupPath}`)
        }
      }

      // Step 6: Independently delete cached thumbnails and all audio tracks (1..6) so one error
      // never skips cleaning the remaining cached files or fails a completed swap.
      try {
        const cachePaths = [
          ...(await getClipThumbnailPaths(clipId)),
          ...getAllClipAudioCachePaths(clipId),
        ]
        const cacheCleanup = await Promise.allSettled(cachePaths.map(removeFileWithRetry))
        cacheCleanup.forEach(result => {
          if (result.status === 'rejected') {
            console.error(`[Main] Failed to clean cached file for ${clipId}:`, result.reason)
          }
        })
      } catch (cacheErr) {
        console.error(`[Main] Failed to list cached files for ${clipId}:`, cacheErr)
      }

      console.log(`[Main] Trim in place complete: ${clipId}, new duration: ${newDuration}s`)

      // Notify renderer to refresh this clip in the Library
      if (mainWindow) {
        sendToMain('clip:trimmed', { clipId, filename: basename(safeClipPath) })
      }

      const warning =
        warnings.length > 0 ? `Trim succeeded with warnings: ${warnings.join('; ')}` : undefined
      return { success: true, newDuration, warning }
    } catch (error) {
      // Clean up temp file on failure
      if (existsSync(tempPath)) {
        try {
          await fsUnlinkAsync(tempPath)
        } catch {
          // ignore cleanup error
        }
      }
      // Restore backup if the original is missing; NEVER delete the backup on failed rollback.
      let preservedBackupPath: string | null = null
      if (backupCreated && !swapped && existsSync(backupPath)) {
        suppressFileWatcher = true
        try {
          if (!existsSync(safeClipPath)) {
            await rename(backupPath, safeClipPath)
          } else {
            preservedBackupPath = backupPath
            console.error(
              `[Main] Trim rollback skipped because destination exists; original backup preserved at: ${backupPath}`
            )
          }
        } catch (restoreErr) {
          preservedBackupPath = backupPath
          console.error(
            `[Main] Failed to restore trim backup; original backup preserved at: ${backupPath}`,
            restoreErr
          )
        } finally {
          suppressFileWatcher = false
        }
      }
      console.error('Failed to trim in place:', error)
      if (preservedBackupPath) {
        throw new Error(
          `Trim failed and could not restore the original automatically. Your original clip backup was preserved at: ${preservedBackupPath}`
        )
      }
      throw error
    } finally {
      trimmingClips.delete(clipId)
    }
  }
)

// Older versions registered this window instead of the recorder, or lost the
// entry during an upgrade. Never registers a development build or a portable
// extraction directory.
async function restoreStartupEntry(): Promise<void> {
  if (!app.isPackaged || isWinUnpackedBuild || isPortable) return
  try {
    const settings = await readNormalizedSettings()
    if (settings.ui.start_with_windows) {
      await repairStartWithWindows(getBackendPaths().backendPath)
    }
  } catch (error) {
    console.error('[Startup] Could not restore Windows startup:', error)
  }
}

// App lifecycle
app.whenReady().then(async () => {
  console.log('App is ready, creating window...')

  await repairSettings().catch(error => console.error('[Settings] Repair failed:', error))

  await tryMigrateLegacyCredentials()

  if (isStartupMode) {
    await startRecorder(getBackendPaths().backendPath)
    await restoreStartupEntry()
    if (!openedWhileStarting) {
      app.quit()
      return
    }
  }

  // Register protocol handler FIRST, before creating window
  // This ensures clipvault:// URLs can be loaded immediately when the window opens
  protocol.registerFileProtocol('clipvault', (request, callback) => {
    try {
      const url = new URL(request.url)
      const host = url.host // "clip" or "thumb"
      const pathname = url.pathname // "/filename.mp4"

      // The URL format is: clipvault://clip/filename.mp4
      // where host = type (clip/thumb), pathname = /filename
      if (!host || !pathname) {
        console.error('Invalid URL format:', { host, pathname })
        callback({ error: -2 }) // net::FAILED
        return
      }

      const type = host
      const encodedFilename = pathname.substring(1) // Remove leading /
      const filePath = resolveProtocolResourcePath(type, encodedFilename)
      if (!filePath) {
        console.error('Rejected protocol request:', { type, encodedFilename })
        callback({ error: -10 }) // net::ACCESS_DENIED
        return
      }

      // Check if file exists
      if (!existsSync(filePath)) {
        console.error('File not found:', filePath)
        callback({ error: -6 }) // net::ERR_FILE_NOT_FOUND
        return
      }

      // registerFileProtocol automatically handles byte-range requests for video seeking
      callback({ path: filePath })
    } catch (error) {
      console.error('Protocol handler error:', error)
      callback({ error: -2 })
    }
  })

  void ensureRecorder()
  const stopStatus = watchRecorderStatus(status => sendToMain('recorder:status', status))
  app.once('before-quit', stopStatus)
  await createWindow().catch(err => {
    console.error('Failed to create window:', err)
  })

  // Reads the registry through reg.exe, so it must not hold up the window.
  void restoreStartupEntry()

  try {
    await ensureClipsDirectory()
    startClipsWatcher()
  } catch (error) {
    console.error('Failed to ensure clips directory:', error)
  }

  // Clean up orphaned cache files on startup
  setTimeout(async () => {
    try {
      console.log('[Main] Running orphaned cache cleanup on startup...')
      if (isQuitting) return
      const clipsPath = getClipsPath()
      const clipFiles = await readdir(clipsPath)
      const result = await cleanupOrphanedCache(
        clipsPath,
        thumbnailsPath,
        clipFiles,
        () => isQuitting
      )
      if (isQuitting) return
      if (result.deletedCount > 0) {
        console.log(`[Main] Cleaned up ${result.deletedCount} orphaned cache files`)
      }
      if (result.errors.length > 0) {
        console.warn('[Main] Cleanup errors:', result.errors)
      }

      const clipNames = new Set(clipFiles)
      await videoMetadataCache.load()
      if (isQuitting) return
      videoMetadataCache.prune(
        path => dirname(path) === resolve(clipsPath) && !clipNames.has(basename(path))
      )

      // Pre-generate thumbnails in background
      void preGenerateThumbnails(clipsPath, clipFiles)

      for (const filename of clipNames) {
        if (isQuitting) return
        if (!filename.endsWith('.clipvault.json')) continue
        try {
          await migrateMetadata(clipsPath, filename)
        } catch (error) {
          console.error('[Main] Failed to migrate', filename, error)
        }
      }
    } catch (error) {
      console.error('[Main] Failed to run startup cleanup:', error)
    }

    if (!isQuitting) {
      try {
        const exportCleanup = await runExportAutoDelete()
        if (exportCleanup.errors.length > 0) {
          console.warn('[Cleanup] Export auto-delete warnings:', exportCleanup.errors)
        }
      } catch (error) {
        console.error('[Main] Failed to run startup export auto-delete:', error)
      }
    }
  }, 5000) // Wait 5 seconds after startup to let backend initialize

  exportCleanupTimer = setInterval(() => {
    void runExportAutoDelete().catch(error =>
      console.error('[Cleanup] Scheduled export auto-delete failed:', error)
    )
  }, EXPORT_AUTO_DELETE_INTERVAL_MS)
  exportCleanupTimer.unref()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  // The portable version waits for its recorder with no window; see exitWhenIdle().
  if (!isPortable || !isRecorderRunning()) app.quit()
})

// Handle app quit
app.on('before-quit', _event => {
  console.log('App is quitting...')
  isQuitting = true
  if (exportCleanupTimer) {
    clearInterval(exportCleanupTimer)
    exportCleanupTimer = null
  }
  saveWindowStateImmediate()
  stopClipsWatcher()
})
