import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  protocol,
  Menu,
  nativeImage,
  Tray,
  Rectangle,
  screen,
  safeStorage,
  Notification,
} from 'electron'
import { dirname, join, basename, resolve, relative, isAbsolute } from 'path'
import {
  readFile,
  writeFile,
  readdir,
  stat,
  realpath as fsRealpath,
  mkdir,
  unlink as fsUnlinkAsync,
  rename,
} from 'fs/promises'
import { existsSync, readFileSync, createWriteStream, createReadStream } from 'fs'
import { request as httpsRequest } from 'https'
import ffmpeg from 'fluent-ffmpeg'
import { spawn, execSync, execFile } from 'child_process'
import { promisify } from 'util'
import { cleanupOrphanedCache, getCacheStats, formatBytes } from './cleanup'
import { exportPreviewTemplate } from './exportPreviewTemplate'
import chokidar from 'chokidar'
import { removeFileWithRetry } from './fileRemoval'

const thumbnailLogPath = join(app.getPath('userData'), 'thumbnail.log')
const execFileAsync = promisify(execFile)

function logThumbnail(message: string): void {
  const timestamp = new Date().toISOString()
  const logLine = `[${timestamp}] ${message}\n`
  console.log('[Thumbnail]', message)
  try {
    const logStream = createWriteStream(thumbnailLogPath, { flags: 'a' })
    logStream.write(logLine)
    logStream.end()
  } catch {
    // Ignore log errors
  }
}

logThumbnail('ClipVault started - Thumbnail Worker Manager initialized')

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

const trayIconPaths = [
  join(process.resourcesPath, 'tray.ico'),
  join(appDir, '..', '..', 'public', 'icons', 'tray.ico'),
  ...dragIconPaths,
]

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

// Disable hardware acceleration to prevent GPU crashes
app.disableHardwareAcceleration()

// Handle uncaught errors to prevent crashes
process.on('uncaughtException', error => {
  console.error('Uncaught Exception:', error)
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

// Disable hardware acceleration BEFORE app is ready (must be called before app is ready)
app.disableHardwareAcceleration()

// Keep references to prevent garbage collection
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let shouldDestroyTrayOnQuit = true
let trayHidden = false
let suppressFileWatcher = false
let backendProcess: ReturnType<typeof spawn> | null = null
let backendStatus: 'stopped' | 'starting' | 'running' = 'stopped'
let captureState: 'starting' | 'ready' | 'waiting' | 'waiting-game' = 'starting'
let capturedGame = ''

function getBackendStatusLabel(): string {
  if (backendStatus === 'running') {
    if (captureState === 'waiting-game') return 'Capture: Waiting for a game'
    if (captureState === 'waiting') return 'Capture: Waiting for the selected window or display'
    if (captureState === 'starting') return 'Capture: Starting...'
    return capturedGame ? `Capture: Recording ${capturedGame}` : 'Service: Running'
  }

  if (backendStatus === 'starting') {
    return 'Service: Starting...'
  }

  return 'Service: Not Running'
}

function getAppStatusLabel(): string {
  return mainWindow ? 'App: Running' : 'App: Exited'
}

function shouldKeepTrayAlive(): boolean {
  return Boolean(mainWindow) || backendStatus !== 'stopped'
}

function updateTrayVisibility(): void {
  if (!tray) {
    return
  }

  if (trayHidden || !shouldKeepTrayAlive()) {
    destroyTray()
    return
  }

  updateTrayPresentation()
}

function showMainWindow(): void {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
    return
  }

  void createWindow()
}

function ensureTray(): void {
  if (tray || trayHidden) {
    return
  }

  createTray()
}

function destroyTray(): void {
  if (!tray) {
    return
  }

  tray.destroy()
  tray = null
}

async function startBackendWithTray(): Promise<boolean> {
  const { backendPath, backendLogPath } = getBackendPaths()

  if (!existsSync(backendPath)) {
    console.warn('Backend executable not found:', backendPath)
    return false
  }

  try {
    console.log('Starting backend with tray from:', backendPath)
    const logStream = createWriteStream(backendLogPath, { flags: 'a' })
    logStream.write(`\n--- Backend tray handoff at ${new Date().toISOString()} ---\n`)
    logStream.end()

    const backendProc = spawn(backendPath, [], {
      detached: true,
      stdio: 'ignore',
    })

    backendProc.unref()
    return true
  } catch (error) {
    console.error('Failed to start backend with tray:', error)
    return false
  }
}

async function exitApp(): Promise<void> {
  if (backendStatus !== 'stopped') {
    killBackend()
    await new Promise(resolve => setTimeout(resolve, 1000))

    const handedOff = await startBackendWithTray()
    if (!handedOff) {
      const restarted = startBackend()
      dialog.showMessageBoxSync({
        type: 'error',
        title: 'ClipVault Error',
        message: 'Failed to exit the app cleanly',
        detail: restarted
          ? 'ClipVault could not hand tray ownership back to the service, so the app was left running.'
          : 'ClipVault could not hand tray ownership back to the service and failed to restart it. The app was left running without the service.',
      })
      return
    }
  }

  shouldDestroyTrayOnQuit = false
  isQuitting = true
  app.quit()
}

function exitService(): void {
  killBackend()
  ensureTray()
  updateTrayVisibility()
}

function startService(): void {
  if (backendStatus !== 'stopped') {
    return
  }

  ensureTray()
  startBackend()
}

function hideTrayIcon(): void {
  trayHidden = true
  destroyTray()
}

function updateTrayPresentation(): void {
  if (!tray) {
    return
  }

  const appStatusLabel = getAppStatusLabel()
  const backendStatusLabel = getBackendStatusLabel()
  tray.setToolTip(`ClipVault\n${appStatusLabel}\n${backendStatusLabel}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: appStatusLabel,
        enabled: false,
      },
      {
        label: backendStatusLabel,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Open ClipVault',
        click: () => {
          showMainWindow()
        },
      },
      {
        label: 'Start Service',
        enabled: backendStatus === 'stopped',
        click: () => {
          startService()
        },
      },
      {
        label: 'Open Clips Folder',
        click: async () => {
          const clipsFolder = getClipsPath()
          if (!existsSync(clipsFolder)) {
            await mkdir(clipsFolder, { recursive: true })
          }
          await shell.openPath(clipsFolder)
        },
      },
      { type: 'separator' },
      {
        label: 'Exit App',
        enabled: Boolean(mainWindow),
        click: () => {
          void exitApp()
        },
      },
      {
        label: 'Exit Service',
        enabled: backendStatus !== 'stopped',
        click: () => {
          exitService()
        },
      },
      {
        label: 'Hide Tray Icon',
        click: () => {
          hideTrayIcon()
        },
      },
    ])
  )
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
const getBackendPaths = () => {
  const inProduction = !isDev
  return {
    backendPath: inProduction
      ? join(process.resourcesPath, 'bin', 'ClipVault.exe')
      : join(appDir, '..', '..', '..', 'bin', 'ClipVault.exe'),
    backendLogPath: inProduction
      ? join(process.resourcesPath, 'bin', 'clipvault.log')
      : join(appDir, '..', '..', '..', 'bin', 'clipvault.log'),
  }
}

// Start backend process
function startBackend(): boolean {
  const { backendPath, backendLogPath } = getBackendPaths()
  const backendArgs = ['--background']

  if (!existsSync(backendPath)) {
    console.warn('Backend executable not found:', backendPath)
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'ClipVault Error',
      message: 'Backend executable not found',
      detail: `Path: ${backendPath}\n\nPlease reinstall ClipVault.`,
    })
    return false
  }

  try {
    backendStatus = 'starting'
    captureState = 'starting'
    capturedGame = ''
    updateTrayVisibility()
    console.log('Spawning backend from:', backendPath)
    console.log('Backend log path:', backendLogPath)

    const logStream = createWriteStream(backendLogPath, { flags: 'a' })
    logStream.write(`\n--- Backend started at ${new Date().toISOString()} ---\n`)

    const backendProc = spawn(backendPath, backendArgs, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdoutPending = ''
    backendProc.stdout.on('data', data => {
      stdoutPending += data.toString()
      const lines = stdoutPending.split(/\r?\n/)
      stdoutPending = lines.pop() ?? ''
      for (const line of lines) {
        if (
          line === '[CAPTURE_STATE]ready' ||
          line === '[CAPTURE_STATE]waiting' ||
          line === '[CAPTURE_STATE]waiting-game'
        ) {
          captureState = line.endsWith('ready')
            ? 'ready'
            : line.endsWith('waiting-game')
              ? 'waiting-game'
              : 'waiting'
          updateTrayVisibility()
        } else if (line.startsWith('[CAPTURE_GAME]')) {
          capturedGame = line.slice('[CAPTURE_GAME]'.length)
          updateTrayVisibility()
        } else if (line.startsWith('[CAPTURE_SAVE_FAILED]')) {
          new Notification({
            title: 'Clip not saved',
            body: line.slice('[CAPTURE_SAVE_FAILED]'.length),
          }).show()
        }
      }
      const text = data.toString().trim()
      if (text) {
        logStream.write(`[STDOUT] ${text}\n`)
      }
    })

    backendProc.stderr.on('data', data => {
      const text = data.toString().trim()
      if (text) {
        logStream.write(`[STDERR] ${text}\n`)
        console.error('[Backend stderr]', text)
      }
    })

    backendProc.on('error', error => {
      console.error('Backend spawn error:', error)
      backendStatus = 'stopped'
      if (backendProcess === backendProc) {
        backendProcess = null
      }
      updateTrayVisibility()
      logStream.write(`[ERROR] Spawn error: ${error}\n`)
      logStream.end()
    })

    backendProc.on('exit', (code, signal) => {
      console.log(`Backend exited with code ${code} and signal ${signal}`)
      logStream.write(`--- Backend exited: code=${code}, signal=${signal} ---\n`)
      logStream.end()
      backendStatus = 'stopped'
      if (backendProcess === backendProc) {
        backendProcess = null
      }
      updateTrayVisibility()
    })

    console.log('Backend spawned with PID:', backendProc.pid)
    backendProcess = backendProc
    backendStatus = 'running'
    updateTrayVisibility()

    backendProc.unref()
    return true
  } catch (error) {
    console.error('Failed to start backend:', error)
    backendStatus = 'stopped'
    updateTrayVisibility()
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'ClipVault Error',
      message: 'Failed to start backend',
      detail: String(error),
    })
    return false
  }
}

function requestBackendStartIfNeeded(): void {
  if (backendStatus !== 'stopped') {
    return
  }

  console.log('Attempting to start backend...')
  startBackend()
}

// Kill backend process
function killBackend(): boolean {
  if (!backendProcess) {
    // Try to find and kill any existing ClipVault.exe processes (backend only)
    try {
      execSync('taskkill /F /IM ClipVault.exe /FI "WINDOWTITLE eq ClipVault"', {
        stdio: 'ignore',
      })
      console.log('Killed existing backend processes')
      backendStatus = 'stopped'
      updateTrayVisibility()
      return true
    } catch {
      // No processes found or already killed
      return false
    }
  }

  try {
    console.log('Killing backend process with PID:', backendProcess.pid)
    backendProcess.kill()
    backendProcess = null
    backendStatus = 'stopped'
    updateTrayVisibility()
    return true
  } catch (error) {
    console.error('Failed to kill backend:', error)
    return false
  }
}

// Restart backend process
async function restartBackend(): Promise<boolean> {
  console.log('Restarting backend...')
  killBackend()

  // Wait a moment for the process to fully terminate
  await new Promise(resolve => setTimeout(resolve, 1000))

  return startBackend()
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

// Default clips path - single source of truth for fallback
const defaultClipsPath = join(app.getPath('videos'), 'ClipVault')

// Get clips path from settings file
function getClipsPath(): string {
  try {
    const settingsPath = getSettingsPath()
    if (existsSync(settingsPath)) {
      const content = readFileSync(settingsPath, 'utf-8')
      const settings = JSON.parse(content)
      if (typeof settings.output_path === 'string' && settings.output_path.trim()) {
        return settings.output_path.trim()
      }
    }
  } catch (error) {
    console.error('Failed to read clips path from settings:', error)
  }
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

async function readStartupRegistryValue(runKey: string, keyName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', runKey, '/v', keyName], {
      windowsHide: true,
    })
    const valueLine = stdout
      .split(/\r?\n/)
      .find(line => line.trim().startsWith(keyName) && line.includes('REG_'))

    if (!valueLine) {
      return null
    }

    const match = valueLine.match(/\bREG_\w+\b\s+(.*)$/)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

async function updateStartupRegistryValue(
  runKey: string,
  keyName: string,
  value: string | null
): Promise<void> {
  if (value != null) {
    await execFileAsync('reg', ['add', runKey, '/v', keyName, '/t', 'REG_SZ', '/d', value, '/f'], {
      windowsHide: true,
    })
    console.log('[Startup] Added ClipVault to Windows startup (background mode)')
    return
  }

  try {
    await execFileAsync('reg', ['delete', runKey, '/v', keyName, '/f'], { windowsHide: true })
    console.log('[Startup] Removed ClipVault from Windows startup')
  } catch (deleteError) {
    try {
      await execFileAsync('reg', ['query', runKey, '/v', keyName], { windowsHide: true })
      throw deleteError
    } catch (queryError) {
      if (queryError === deleteError) {
        throw deleteError
      }
      console.log('[Startup] Startup registry entry was already absent')
    }
  }
}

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

// Check if running in startup mode (no window, just backend)
const isStartupMode = process.argv.includes('--startup')
const launchedFromBackendTray = process.argv.includes('--from-backend-tray')
console.log('[Main] Startup mode:', isStartupMode)
console.log('[Main] Launched from backend tray:', launchedFromBackendTray)
const isWinUnpackedBuild = !isDev && process.execPath.toLowerCase().includes('\\win-unpacked\\')
let unpackedBuildWarningShown = false

// Single instance lock - prevent multiple app instances
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  console.log('Another instance is already running. Quitting.')
  app.quit()
} else {
  // When a second instance tries to run, focus the existing window AND ensure backend is running
  app.on('second-instance', (_, commandLine) => {
    console.log('Second instance detected, focusing existing window and checking backend')

    // If no window exists (startup mode), create one
    if (!mainWindow && !commandLine.includes('--startup')) {
      console.log('Second instance: Creating window (was in startup mode)')
      createWindow()
    } else if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore()
      }
      mainWindow.show()
      mainWindow.focus()
    }

    // Try to start backend again (in case it was stopped)
    const inProduction = !isDev
    const backendPath = inProduction
      ? join(process.resourcesPath, 'bin', 'ClipVault.exe')
      : join(appDir, '..', '..', '..', 'bin', 'ClipVault.exe')

    if (backendStatus === 'stopped' && existsSync(backendPath)) {
      try {
        console.log('Second instance: Starting backend through shared path')
        requestBackendStartIfNeeded()
      } catch (error) {
        console.error('Second instance: Failed to start backend:', error)
      }
    }
  })
}

// Register custom protocol before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'clipvault',
    privileges: {
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
])

// Backend configuration loader
// Create system tray icon
function createTray(): void {
  console.log('Creating tray icon...')

  // Try to load an icon
  let icon: Electron.NativeImage | undefined
  const trayIconPath = trayIconPaths.find(p => existsSync(p))
  if (trayIconPath) {
    icon = nativeImage.createFromPath(trayIconPath)
    if (icon.isEmpty()) {
      icon = undefined
    }
  }

  // Use default icon if custom one not found
  if (!icon) {
    icon = nativeImage.createFromPath(join(appDir, '..', 'renderer', 'favicon.ico'))
    if (icon?.isEmpty()) {
      icon = undefined
    }
  }

  tray = new Tray(icon || nativeImage.createEmpty())
  trayHidden = false
  updateTrayPresentation()

  tray.on('click', () => {
    showMainWindow()
  })

  tray.on('double-click', () => {
    showMainWindow()
  })

  tray.on('right-click', () => {
    updateTrayPresentation()
    tray?.popUpContextMenu()
  })

  console.log('Tray icon created')
}

async function createWindow() {
  console.log('Creating main window...')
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
      sandbox: false,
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
  console.log('Main window created, loading content...')

  if (savedWindowState?.isMaximized) {
    mainWindow.maximize()
  }

  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)
  mainWindow.on('maximize', scheduleWindowStateSave)
  mainWindow.on('unmaximize', scheduleWindowStateSave)

  // Load the app
  try {
    if (isDev) {
      await mainWindow.loadURL('http://localhost:5173')
      console.log('Loaded dev URL, opening devtools...')
      mainWindow.webContents.openDevTools()
    } else {
      await mainWindow.loadFile(
        isDev
          ? join(appDir, '..', 'renderer', 'index.html')
          : join(process.resourcesPath, 'app.asar', 'dist', 'renderer', 'index.html')
      )
      console.log('Loaded production HTML file')
    }
  } catch (error) {
    console.error('Error loading window content:', error)
  }

  // Remove default menu bar
  Menu.setApplicationMenu(null)

  // Handle renderer crashes gracefully
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('Window crashed!', details)
    if (details.reason !== 'killed' && details.reason !== 'clean-exit') {
      mainWindow?.reload()
    }
  })

  // Handle GPU process crashes
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU') {
      console.error('GPU process crashed!', details)
    }
  })

  mainWindow.once('ready-to-show', () => {
    console.log('Window ready to show, showing now...')
    mainWindow?.show()
    mainWindow?.focus()
    void maybeWarnAboutUnpackedBuild()
  })

  // Fallback: Show window after 2 seconds even if ready-to-show doesn't fire
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      console.log('Fallback: forcing window to show after timeout')
      mainWindow.show()
      mainWindow.focus()
    }
  }, 2000)

  // Minimize to tray instead of closing
  mainWindow.on('close', event => {
    if (!isQuitting && tray && !trayHidden) {
      event.preventDefault()
      console.log('Minimizing to tray instead of closing')
      scheduleWindowStateSave()
      mainWindow?.hide()
    }
  })

  mainWindow.on('page-title-updated', event => {
    event.preventDefault()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    // Reset quitting state so a manual window close still leaves the tray active.
    isQuitting = false
    updateTrayVisibility()
  })

  // F12 to toggle devtools
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12') {
      mainWindow?.webContents.toggleDevTools()
      event.preventDefault()
    }
  })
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
  },
  ui: {
    show_notifications: true,
    play_sound: true,
    minimize_to_tray: true,
    start_with_windows: false,
    library_hover_preview: true,
    first_run_completed: false,
  },
  launcher: {
    autostart_backend: true,
    backend_mode: 'tray',
    single_instance: true,
  },
  social: {
    discord: {
      webhook_url: '',
      default_message_template: 'New clip from ClipVault: {clip_name}',
    },
    youtube: {
      auth_mode: 'managed' as 'managed' | 'custom',
      client_id: '',
      client_secret: '',
      refresh_token: '',
      access_token: '',
      token_expiry: 0,
      channel_id: '',
      channel_title: '',
      default_privacy: 'unlisted',
      default_title_template: '{clip_name}',
      default_description: 'Shared from ClipVault',
      default_tags: [] as string[],
    },
  },
}

const normalizeSettings = (raw: unknown, fileExists: boolean) => {
  const base = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const socialBase =
    base.social && typeof base.social === 'object' ? (base.social as Record<string, unknown>) : {}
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
    social: {
      ...defaultSettings.social,
      ...socialBase,
      discord: {
        ...defaultSettings.social.discord,
        ...(socialBase.discord && typeof socialBase.discord === 'object' ? socialBase.discord : {}),
      },
      youtube: {
        ...defaultSettings.social.youtube,
        ...(socialBase.youtube && typeof socialBase.youtube === 'object' ? socialBase.youtube : {}),
      },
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

  if (typeof merged.ui.library_hover_preview !== 'boolean') {
    merged.ui.library_hover_preview = true
  }

  if (fileExists && typeof merged.ui.first_run_completed !== 'boolean') {
    merged.ui.first_run_completed = true
  }

  if (!fileExists && typeof merged.ui.first_run_completed !== 'boolean') {
    merged.ui.first_run_completed = false
  }

  if (typeof merged.social.discord.webhook_url !== 'string') {
    merged.social.discord.webhook_url = ''
  }
  merged.social.discord.webhook_url = merged.social.discord.webhook_url.trim()

  if (typeof merged.social.discord.default_message_template !== 'string') {
    merged.social.discord.default_message_template =
      defaultSettings.social.discord.default_message_template
  }

  if (typeof merged.social.youtube.client_id !== 'string') {
    merged.social.youtube.client_id = ''
  }
  merged.social.youtube.client_id = merged.social.youtube.client_id.trim()
  if (!['managed', 'custom'].includes(merged.social.youtube.auth_mode)) {
    merged.social.youtube.auth_mode = 'managed'
  }
  if (typeof merged.social.youtube.client_secret !== 'string') {
    merged.social.youtube.client_secret = ''
  }
  merged.social.youtube.client_secret = merged.social.youtube.client_secret.trim()
  if (typeof merged.social.youtube.refresh_token !== 'string') {
    merged.social.youtube.refresh_token = ''
  }
  merged.social.youtube.refresh_token = merged.social.youtube.refresh_token.trim()
  if (typeof merged.social.youtube.access_token !== 'string') {
    merged.social.youtube.access_token = ''
  }
  merged.social.youtube.access_token = merged.social.youtube.access_token.trim()
  if (typeof merged.social.youtube.channel_id !== 'string') {
    merged.social.youtube.channel_id = ''
  }
  if (typeof merged.social.youtube.channel_title !== 'string') {
    merged.social.youtube.channel_title = ''
  }
  if (typeof merged.social.youtube.default_title_template !== 'string') {
    merged.social.youtube.default_title_template =
      defaultSettings.social.youtube.default_title_template
  }
  if (typeof merged.social.youtube.default_description !== 'string') {
    merged.social.youtube.default_description = defaultSettings.social.youtube.default_description
  }
  if (
    typeof merged.social.youtube.token_expiry !== 'number' ||
    !Number.isFinite(merged.social.youtube.token_expiry)
  ) {
    merged.social.youtube.token_expiry = 0
  }

  if (!['private', 'unlisted', 'public'].includes(merged.social.youtube.default_privacy)) {
    merged.social.youtube.default_privacy = 'unlisted'
  }

  if (!Array.isArray(merged.social.youtube.default_tags)) {
    merged.social.youtube.default_tags = []
  }
  merged.social.youtube.default_tags = merged.social.youtube.default_tags
    .filter((tag): tag is string => typeof tag === 'string')
    .map(tag => tag.trim())
    .filter(Boolean)
    .slice(0, 15)

  return merged
}

type NormalizedSettings = ReturnType<typeof normalizeSettings>

type YouTubeAuthMode = 'managed' | 'custom'

type ResolvedYouTubeCredentials = {
  mode: YouTubeAuthMode
  clientId: string
  clientSecret: string
}

const getManagedYouTubeCredentials = () => {
  const clientId =
    process.env.CLIPVAULT_YOUTUBE_CLIENT_ID?.trim() || process.env.YOUTUBE_CLIENT_ID?.trim() || ''
  const clientSecret =
    process.env.CLIPVAULT_YOUTUBE_CLIENT_SECRET?.trim() ||
    process.env.YOUTUBE_CLIENT_SECRET?.trim() ||
    ''

  return {
    clientId,
    clientSecret,
    available: Boolean(clientId && clientSecret),
  }
}

const resolveYouTubeAuthMode = (
  settings: NormalizedSettings,
  requestedMode?: string
): YouTubeAuthMode => {
  if (requestedMode === 'managed' || requestedMode === 'custom') {
    return requestedMode
  }

  if (settings.social.youtube.auth_mode === 'custom') {
    return 'custom'
  }

  const managed = getManagedYouTubeCredentials()
  return managed.available ? 'managed' : 'custom'
}

const resolveYouTubeCredentials = (
  settings: NormalizedSettings,
  requestedMode?: string,
  overrides?: { clientId?: string; clientSecret?: string }
): ResolvedYouTubeCredentials => {
  const mode = resolveYouTubeAuthMode(settings, requestedMode)

  if (mode === 'managed') {
    const managed = getManagedYouTubeCredentials()
    if (!managed.available) {
      throw new Error('ClipVault-managed YouTube sign-in is unavailable in this build.')
    }

    return {
      mode,
      clientId: managed.clientId,
      clientSecret: managed.clientSecret,
    }
  }

  const clientId = overrides?.clientId?.trim() || settings.social.youtube.client_id.trim() || ''
  const clientSecret =
    overrides?.clientSecret?.trim() || settings.social.youtube.client_secret.trim() || ''

  if (!clientId || !clientSecret) {
    throw new Error('Client ID and Client Secret are required for custom YouTube setup.')
  }

  return {
    mode,
    clientId,
    clientSecret,
  }
}

const getYouTubeProviderInfo = (settings: NormalizedSettings) => {
  const managed = getManagedYouTubeCredentials()
  return {
    managedAvailable: managed.available,
    activeMode: resolveYouTubeAuthMode(settings),
    recommendedMode: managed.available ? ('managed' as const) : ('custom' as const),
  }
}

const getConfigDir = (): string => {
  const appDataPath = process.env.APPDATA || app.getPath('appData')
  return join(appDataPath, 'ClipVault')
}

type PersistedSecureYouTubeSecrets = {
  version: number
  provider: 'youtube'
  clientSecret?: string
  refreshToken?: string
  accessToken?: string
}

type YouTubeSecretSnapshot = {
  clientSecret: string
  refreshToken: string
  accessToken: string
}

const getSecureSettingsPath = (): string => {
  return join(getConfigDir(), 'settings.secure.json')
}

const encryptSecretForStorage = (secretValue: string): string => {
  const trimmedValue = secretValue.trim()
  if (!trimmedValue) {
    return ''
  }

  const encryptedValue = safeStorage.encryptString(trimmedValue)
  return encryptedValue.toString('base64')
}

const decryptSecretFromStorage = (encryptedValue: unknown): string => {
  if (typeof encryptedValue !== 'string' || !encryptedValue.trim()) {
    return ''
  }

  try {
    const encryptedBuffer = Buffer.from(encryptedValue, 'base64')
    return safeStorage.decryptString(encryptedBuffer)
  } catch {
    return ''
  }
}

const persistSecureYouTubeSecrets = async (secrets: YouTubeSecretSnapshot): Promise<void> => {
  const secureSettingsPath = getSecureSettingsPath()
  const hasSecrets = Boolean(secrets.clientSecret || secrets.refreshToken || secrets.accessToken)

  if (!hasSecrets) {
    if (existsSync(secureSettingsPath)) {
      await fsUnlinkAsync(secureSettingsPath).catch(() => {})
    }
    return
  }

  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure credential storage is unavailable on this system.')
  }

  const payload: PersistedSecureYouTubeSecrets = {
    version: 1,
    provider: 'youtube',
    clientSecret: encryptSecretForStorage(secrets.clientSecret),
    refreshToken: encryptSecretForStorage(secrets.refreshToken),
    accessToken: encryptSecretForStorage(secrets.accessToken),
  }

  await writeFile(secureSettingsPath, JSON.stringify(payload, null, 2), 'utf-8')
}

const readSecureYouTubeSecrets = async (): Promise<Partial<YouTubeSecretSnapshot>> => {
  const secureSettingsPath = getSecureSettingsPath()
  if (!existsSync(secureSettingsPath)) {
    return {}
  }

  if (!safeStorage.isEncryptionAvailable()) {
    console.error(
      '[Settings] Secure credential storage is unavailable; cannot decrypt YouTube secrets.'
    )
    return {}
  }

  try {
    const content = await readFile(secureSettingsPath, 'utf-8')
    const parsed = JSON.parse(content) as PersistedSecureYouTubeSecrets

    return {
      clientSecret: decryptSecretFromStorage(parsed.clientSecret),
      refreshToken: decryptSecretFromStorage(parsed.refreshToken),
      accessToken: decryptSecretFromStorage(parsed.accessToken),
    }
  } catch (error) {
    console.error('[Settings] Failed to read secure YouTube secrets:', error)
    return {}
  }
}

const persistNormalizedSettings = async (settings: NormalizedSettings): Promise<void> => {
  const configDir = getConfigDir()
  const settingsPath = getSettingsPath()

  if (!existsSync(configDir)) {
    await mkdir(configDir, { recursive: true })
  }

  const normalizedToPersist = normalizeSettings(settings, true)
  const secretSnapshot: YouTubeSecretSnapshot = {
    clientSecret: normalizedToPersist.social.youtube.client_secret.trim(),
    refreshToken: normalizedToPersist.social.youtube.refresh_token.trim(),
    accessToken: normalizedToPersist.social.youtube.access_token.trim(),
  }

  try {
    await persistSecureYouTubeSecrets(secretSnapshot)
  } catch (error) {
    console.error('[Settings] Failed to persist secure YouTube secrets:', error)
    throw error
  }

  const sanitizedSettings = normalizeSettings(normalizedToPersist, true)
  sanitizedSettings.social.youtube.client_secret = ''
  sanitizedSettings.social.youtube.refresh_token = ''
  sanitizedSettings.social.youtube.access_token = ''

  await writeFile(settingsPath, JSON.stringify(sanitizedSettings, null, 2), 'utf-8')
}

const readNormalizedSettings = async (): Promise<NormalizedSettings> => {
  const settingsPath = getSettingsPath()
  const fileExists = existsSync(settingsPath)

  if (!fileExists) {
    return normalizeSettings(null, false)
  }

  try {
    const content = await readFile(settingsPath, 'utf-8')
    const normalized = normalizeSettings(JSON.parse(content), true)

    const secureSecrets = await readSecureYouTubeSecrets()

    const plaintextSecrets: YouTubeSecretSnapshot = {
      clientSecret: normalized.social.youtube.client_secret.trim(),
      refreshToken: normalized.social.youtube.refresh_token.trim(),
      accessToken: normalized.social.youtube.access_token.trim(),
    }

    const resolvedSecrets: YouTubeSecretSnapshot = {
      clientSecret:
        typeof secureSecrets.clientSecret === 'string' ? secureSecrets.clientSecret.trim() : '',
      refreshToken:
        typeof secureSecrets.refreshToken === 'string' ? secureSecrets.refreshToken.trim() : '',
      accessToken:
        typeof secureSecrets.accessToken === 'string' ? secureSecrets.accessToken.trim() : '',
    }

    const migrationSecrets: Partial<YouTubeSecretSnapshot> = {}

    if (!resolvedSecrets.clientSecret && plaintextSecrets.clientSecret) {
      migrationSecrets.clientSecret = plaintextSecrets.clientSecret
    }
    if (!resolvedSecrets.refreshToken && plaintextSecrets.refreshToken) {
      migrationSecrets.refreshToken = plaintextSecrets.refreshToken
    }
    if (!resolvedSecrets.accessToken && plaintextSecrets.accessToken) {
      migrationSecrets.accessToken = plaintextSecrets.accessToken
    }

    if (
      migrationSecrets.clientSecret ||
      migrationSecrets.refreshToken ||
      migrationSecrets.accessToken
    ) {
      try {
        const nextSecrets: YouTubeSecretSnapshot = {
          clientSecret: resolvedSecrets.clientSecret || migrationSecrets.clientSecret || '',
          refreshToken: resolvedSecrets.refreshToken || migrationSecrets.refreshToken || '',
          accessToken: resolvedSecrets.accessToken || migrationSecrets.accessToken || '',
        }

        await persistSecureYouTubeSecrets(nextSecrets)
        resolvedSecrets.clientSecret = nextSecrets.clientSecret
        resolvedSecrets.refreshToken = nextSecrets.refreshToken
        resolvedSecrets.accessToken = nextSecrets.accessToken

        const migratedSanitizedSettings = normalizeSettings(normalized, true)
        migratedSanitizedSettings.social.youtube.client_secret = ''
        migratedSanitizedSettings.social.youtube.refresh_token = ''
        migratedSanitizedSettings.social.youtube.access_token = ''

        await writeFile(settingsPath, JSON.stringify(migratedSanitizedSettings, null, 2), 'utf-8')
      } catch (error) {
        console.error('[Settings] Failed to migrate legacy plaintext YouTube secrets:', error)
      }
    }

    normalized.social.youtube.client_secret = ''
    normalized.social.youtube.refresh_token = ''
    normalized.social.youtube.access_token = ''

    if (resolvedSecrets.clientSecret) {
      normalized.social.youtube.client_secret = resolvedSecrets.clientSecret
    }
    if (resolvedSecrets.refreshToken) {
      normalized.social.youtube.refresh_token = resolvedSecrets.refreshToken
    }
    if (resolvedSecrets.accessToken) {
      normalized.social.youtube.access_token = resolvedSecrets.accessToken
    }

    return normalized
  } catch (error) {
    console.error('Failed to parse settings, using defaults:', error)
    return normalizeSettings(null, false)
  }
}

const sanitizeSettingsForRenderer = (settings: NormalizedSettings): NormalizedSettings => {
  const safe = normalizeSettings(settings, true)
  safe.social.discord.webhook_url = safe.social.discord.webhook_url
    ? DISCORD_WEBHOOK_RENDERER_PLACEHOLDER
    : ''
  safe.social.youtube.access_token = ''
  safe.social.youtube.refresh_token = ''
  safe.social.youtube.token_expiry = 0
  safe.social.youtube.client_secret = ''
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
const DISCORD_WEBHOOK_RENDERER_PLACEHOLDER = 'configured'
const WINDOWS_RESERVED_FILENAME_CHARS_REGEX = /[<>:"/\\|?*]/
const WINDOWS_RESERVED_DEVICE_NAME_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

const isSafeClipId = (clipId: string): boolean => {
  if (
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

const isSafeProtocolFilename = (fileName: string, expectedExtension: string): boolean => {
  if (!fileName.trim() || WINDOWS_RESERVED_FILENAME_CHARS_REGEX.test(fileName)) {
    return false
  }

  if (!fileName.toLowerCase().endsWith(expectedExtension)) {
    return false
  }

  for (let index = 0; index < fileName.length; index += 1) {
    if (fileName.charCodeAt(index) < 32) {
      return false
    }
  }

  return true
}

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

const ensureSafeClipMetadataPath = (clipId: string): string =>
  ensureSafeClipScopedPath(join(getClipsPath(), 'clips-metadata'), clipId, '.json')

const ensureSafeClipVideoPath = (clipId: string): string =>
  ensureSafeClipScopedPath(getClipsPath(), clipId, '.mp4')

const ensureSafeClipThumbnailPath = (clipId: string): string =>
  ensureSafeClipScopedPath(thumbnailsPath, clipId, '.jpg')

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
    const incomingWebhookUrl = normalized.social.discord.webhook_url.trim()

    if (!incomingWebhookUrl) {
      normalized.social.discord.webhook_url = ''
    } else if (incomingWebhookUrl === DISCORD_WEBHOOK_RENDERER_PLACEHOLDER) {
      normalized.social.discord.webhook_url = existingSettings.social.discord.webhook_url
    }

    const incomingClientId = normalized.social.youtube.client_id.trim()
    const incomingClientSecret = normalized.social.youtube.client_secret.trim()
    const authModeChanged =
      normalized.social.youtube.auth_mode !== existingSettings.social.youtube.auth_mode
    const clientIdChanged =
      incomingClientId.length > 0 &&
      incomingClientId !== existingSettings.social.youtube.client_id.trim()
    const clientSecretChanged =
      incomingClientSecret.length > 0 &&
      incomingClientSecret !== existingSettings.social.youtube.client_secret.trim()

    // Preserve sensitive YouTube credentials/tokens unless explicitly provided.
    if (!normalized.social.youtube.client_id && existingSettings.social.youtube.client_id) {
      normalized.social.youtube.client_id = existingSettings.social.youtube.client_id
    }
    if (!normalized.social.youtube.client_secret && existingSettings.social.youtube.client_secret) {
      normalized.social.youtube.client_secret = existingSettings.social.youtube.client_secret
    }

    if (authModeChanged || clientIdChanged || clientSecretChanged) {
      // OAuth client/mode changed; clear connection state and require reconnect.
      normalized.social.youtube.refresh_token = ''
      normalized.social.youtube.access_token = ''
      normalized.social.youtube.token_expiry = 0
      normalized.social.youtube.channel_id = ''
      normalized.social.youtube.channel_title = ''
    } else {
      if (
        !normalized.social.youtube.refresh_token &&
        existingSettings.social.youtube.refresh_token
      ) {
        normalized.social.youtube.refresh_token = existingSettings.social.youtube.refresh_token
      }
      if (!normalized.social.youtube.access_token && existingSettings.social.youtube.access_token) {
        normalized.social.youtube.access_token = existingSettings.social.youtube.access_token
      }
      if (!normalized.social.youtube.token_expiry && existingSettings.social.youtube.token_expiry) {
        normalized.social.youtube.token_expiry = existingSettings.social.youtube.token_expiry
      }
      if (!normalized.social.youtube.channel_id && existingSettings.social.youtube.channel_id) {
        normalized.social.youtube.channel_id = existingSettings.social.youtube.channel_id
      }
      if (
        !normalized.social.youtube.channel_title &&
        existingSettings.social.youtube.channel_title
      ) {
        normalized.social.youtube.channel_title = existingSettings.social.youtube.channel_title
      }
    }

    if (normalized.ui.first_run_completed == null) {
      normalized.ui.first_run_completed = true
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
    const restarted = restartRequired ? await restartBackend() : false

    return { success: true, restarted, restartRequired }
  } catch (error) {
    console.error('Failed to save settings:', error)
    return { success: false, error: String(error) }
  }
})

// Restart backend manually
ipcMain.handle('backend:restart', async () => {
  try {
    const restarted = await restartBackend()
    return { success: true, restarted }
  } catch (error) {
    console.error('Failed to restart backend:', error)
    throw error
  }
})

// Set start with Windows
ipcMain.handle('settings:setStartup', async (_, enabled: boolean) => {
  try {
    const exePath = process.execPath
    const keyName = 'ClipVault'
    const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
    const startupValue = `"${exePath}" --startup`
    const previousRegistryValue = await readStartupRegistryValue(runKey, keyName)

    await updateStartupRegistryValue(runKey, keyName, enabled ? startupValue : null)

    const settings = await readNormalizedSettings()
    settings.ui.start_with_windows = enabled
    try {
      await persistNormalizedSettings(settings)
    } catch (persistError) {
      try {
        await updateStartupRegistryValue(runKey, keyName, previousRegistryValue)
      } catch (restoreError) {
        console.error('[Startup] Failed to restore previous startup registry state:', restoreError)
      }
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

ipcMain.handle('system:getCaptureWindows', async () => {
  const { backendPath } = getBackendPaths()
  const { stdout } = await execFileAsync(backendPath, ['--list-windows'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  return JSON.parse(stdout)
})

ipcMain.handle('audio:getDevices', async (_, type: 'output' | 'input') => {
  try {
    const { backendPath } = getBackendPaths()

    if (!existsSync(backendPath)) {
      console.warn('Backend executable not found for audio device enumeration')
      return []
    }

    // Use async execFile to avoid blocking the main process
    const { stdout } = await execFileAsync(backendPath, ['--list-audio-devices'], {
      encoding: 'utf8',
      timeout: 5000,
    })

    try {
      const devices = JSON.parse(stdout)
      if (type === 'output') {
        return devices.filter((d: { type: string }) => d.type === 'output')
      } else {
        return devices.filter((d: { type: string }) => d.type === 'input')
      }
    } catch {
      console.error('Failed to parse audio devices:', stdout)
      return []
    }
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

    const files = await readdir(clipsDir)
    const clips = await Promise.all(
      files
        .filter(file => file.endsWith('.mp4'))
        .map(async filename => {
          const filePath = join(clipsDir, filename)
          const stats = await stat(filePath)
          const clipId = filename.replace('.mp4', '')
          const metadataPath = join(metadataDir, `${clipId}.json`)

          let metadata: Record<string, unknown> | null = null
          try {
            if (existsSync(metadataPath)) {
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
          }
        })
    )

    for (const update of pendingMetadataUpdates) {
      try {
        await writeFile(update.metadataPath, JSON.stringify(update.metadata, null, 2), 'utf-8')
        migratedGameTags += 1
      } catch (error) {
        console.error('Failed to write migrated metadata:', error)
      }
    }

    if (migratedGameTags > 0) {
      console.log(`[METADATA] Migrated ${migratedGameTags} game tags to canonical names`)
    }

    return clips.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  } catch (error) {
    console.error('Failed to get clips list:', error)
    throw error
  }
})

// A new or edited clip can be refreshed without rereading the whole library.
ipcMain.handle('clips:get', async (_, clipId: string) => {
  const path = ensureSafeClipVideoPath(clipId)
  try {
    const stats = await stat(path)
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
const pendingMetadataSaves = new Map<string, Promise<boolean>>()

async function saveClipMetadata(clipId: string, metadata: unknown): Promise<boolean> {
  try {
    console.log('[METADATA] Saving metadata for clip:', clipId)
    const metadataDir = join(getClipsPath(), 'clips-metadata')
    if (!existsSync(metadataDir)) {
      await mkdir(metadataDir, { recursive: true })
    }
    const metadataPath = ensureSafeClipMetadataPath(clipId)
    const gameAliasMap = await ensureGameAliasMapLoaded()

    let metadataToSave: unknown = metadata
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      const normalized = normalizeGameTagInMetadata(
        { ...(metadata as Record<string, unknown>) },
        gameAliasMap
      )
      metadataToSave = normalized.metadata
    }

    if (!existsSync(ensureSafeClipVideoPath(clipId))) return false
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
  if (deletingClips.has(clipId)) return false
  const job = (pendingMetadataSaves.get(clipId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => saveClipMetadata(clipId, metadata))
    .finally(() => {
      if (pendingMetadataSaves.get(clipId) === job) pendingMetadataSaves.delete(clipId)
    })
  pendingMetadataSaves.set(clipId, job)
  return job
})

// Get clip metadata
ipcMain.handle('clips:getMetadata', async (_, clipId: string) => {
  try {
    const metadataPath = ensureSafeClipMetadataPath(clipId)
    if (!existsSync(metadataPath)) {
      return null
    }
    const content = await readFile(metadataPath, 'utf-8')
    const parsed = JSON.parse(content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return parsed
    }

    const gameAliasMap = await ensureGameAliasMapLoaded()
    const normalized = normalizeGameTagInMetadata(parsed as Record<string, unknown>, gameAliasMap)

    if (normalized.changed && normalized.metadata) {
      await writeFile(metadataPath, JSON.stringify(normalized.metadata, null, 2), 'utf-8')
    }

    return normalized.metadata
  } catch (error) {
    console.error('Failed to get metadata:', error)
    return null
  }
})

// Delete clip after readers have released the file.
ipcMain.handle('clips:delete', async (_, clipId: string) => {
  const videoPath = ensureSafeClipVideoPath(clipId)
  deletingClips.add(clipId)
  try {
    audioExtractionControllers.get(clipId)?.abort()
    await Promise.allSettled([
      activeThumbnailJobs.has(clipId) ? pendingThumbnailJobs.get(clipId) : undefined,
      activeAudioExtractions.get(clipId),
      pendingMetadataSaves.get(clipId),
    ])
    await removeFileWithRetry(videoPath)
    // Cache cleanup must not turn a successful video deletion into a reported failure.
    const cleanup = await Promise.allSettled(
      [
        ensureSafeClipMetadataPath(clipId),
        ensureSafeClipThumbnailPath(clipId),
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

// Save editor state (playhead only, since trim/audio are in main metadata)
ipcMain.handle('editor:saveState', async (_, clipId: string, state: unknown) => {
  try {
    const metadataDir = join(getClipsPath(), 'clips-metadata')
    if (!existsSync(metadataDir)) {
      await mkdir(metadataDir, { recursive: true })
    }
    const statePath = ensureSafeClipMetadataPath(clipId)
    // Merge with existing metadata if any
    const existingContent = existsSync(statePath)
      ? JSON.parse(await readFile(statePath, 'utf-8'))
      : {}
    const existingObj =
      typeof existingContent === 'object' && existingContent !== null ? existingContent : {}
    const stateObj = typeof state === 'object' && state !== null ? state : {}
    const mergedState = { ...existingObj, ...stateObj } as Record<string, unknown>

    const gameAliasMap = await ensureGameAliasMapLoaded()
    const normalized = normalizeGameTagInMetadata(mergedState, gameAliasMap)

    await writeFile(statePath, JSON.stringify(normalized.metadata, null, 2), 'utf-8')
    console.log(`[Editor] Saved state for clip ${clipId}`)
    return true
  } catch (error) {
    console.error('Failed to save editor state:', error)
    throw error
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

// Show save dialog
ipcMain.handle('dialog:save', async (_, options) => {
  if (!mainWindow) return null
  const result = await dialog.showSaveDialog(mainWindow, options)
  return result
})

// Get all existing thumbnails (for instant library loading)
ipcMain.handle('clips:getExistingThumbnails', async () => {
  try {
    if (!existsSync(thumbnailsPath)) {
      return {}
    }

    const files = await readdir(thumbnailsPath)
    const thumbnails: { [clipId: string]: string } = {}

    for (const file of files) {
      if (file.endsWith('.jpg')) {
        const clipId = file.replace('.jpg', '')
        thumbnails[clipId] = `clipvault://thumb/${encodeURIComponent(file)}`
      }
    }

    console.log(`[Thumbnails] Found ${Object.keys(thumbnails).length} existing thumbnails`)
    return thumbnails
  } catch (error) {
    console.error('[Thumbnails] Error getting existing thumbnails:', error)
    return {}
  }
})

// All thumbnail callers share one queue and one in-flight job per clip.
let thumbnailQueue: Promise<unknown> = Promise.resolve()
const pendingThumbnailJobs = new Map<string, Promise<string>>()
const activeThumbnailJobs = new Set<string>()

function generateClipThumbnail(clipId: string, videoPath: string): Promise<string> {
  const thumbnailPath = ensureSafeClipThumbnailPath(clipId)
  const expectedVideoPath = ensureSafeClipVideoPath(clipId)
  if (resolve(videoPath).toLowerCase() !== resolve(expectedVideoPath).toLowerCase()) {
    return Promise.reject(new Error('Thumbnail path does not match the clip.'))
  }
  const existing = pendingThumbnailJobs.get(clipId)
  if (existing) return existing
  const job = thumbnailQueue
    .then(async () => {
      if (deletingClips.has(clipId)) throw new Error('Clip is being deleted.')
      if (!existsSync(expectedVideoPath)) throw new Error('Clip no longer exists.')
      activeThumbnailJobs.add(clipId)
      const url = 'clipvault://thumb/' + encodeURIComponent(clipId + '.jpg')
      if (existsSync(thumbnailPath)) return url
      await mkdir(thumbnailsPath, { recursive: true })
      try {
        await new Promise<void>((resolve, reject) => {
          ffmpeg(expectedVideoPath)
            .inputOptions(['-ss', '0.5', '-threads', '1'])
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
            ])
            .output(thumbnailPath)
            .on('end', () => resolve())
            .on('error', reject)
            .run()
        })
        return url
      } catch (error) {
        await removeFileWithRetry(thumbnailPath).catch(() => {})
        throw error
      }
    })
    .finally(() => {
      pendingThumbnailJobs.delete(clipId)
      activeThumbnailJobs.delete(clipId)
    })
  pendingThumbnailJobs.set(clipId, job)
  thumbnailQueue = job.catch(() => {})
  return job
}

ipcMain.handle('clips:generateThumbnail', (_, clipId: string, videoPath: string) =>
  generateClipThumbnail(clipId, videoPath)
)

// Get video file URL for loading in video element
ipcMain.handle('video:getFileUrl', async (_, filename: string) => {
  try {
    const filePath = join(getClipsPath(), filename)

    if (!existsSync(filePath)) {
      console.error('Video file not found:', filePath)
      return { success: false, error: 'File not found' }
    }

    // Return the file:// URL which the renderer can use directly
    // Note: webSecurity is disabled in the window, so file:// URLs work
    const fileUrl = `file:///${filePath.replace(/\\/g, '/')}`
    console.log('Returning video file URL:', fileUrl)

    return { success: true, url: fileUrl, path: filePath }
  } catch (error) {
    console.error('Error getting video file URL:', error)
    return { success: false, error: String(error) }
  }
})

// Get video metadata (duration, resolution, etc.)
ipcMain.handle('clips:getVideoMetadata', async (_, videoPath: string) => {
  try {
    return new Promise((resolve, reject) => {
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
        })
      })
    })
  } catch (error) {
    console.error('Failed to get video metadata:', error)
    throw error
  }
})

// Fill missing thumbnails without delaying already-cached clips.
async function preGenerateThumbnails() {
  try {
    const clipsDir = getClipsPath()
    const files = await readdir(clipsDir)
    for (const filename of files.filter(file => file.endsWith('.mp4'))) {
      const clipId = filename.slice(0, -4)
      if (existsSync(ensureSafeClipThumbnailPath(clipId)) || deletingClips.has(clipId)) continue
      await generateClipThumbnail(clipId, join(clipsDir, filename)).catch(error =>
        logThumbnail('Pre-generation failed: ' + filename + ': ' + error)
      )
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  } catch (error) {
    logThumbnail(`Pre-generation error: ${String(error)}`)
  }
}

// Watch clips folder for new files and generate thumbnails instantly
// This is the KEY to fast library loading - thumbnails are ready before you open the Library
let clipsWatcher: ReturnType<typeof chokidar.watch> | null = null
let watchedClipsPath: string | null = null

function startClipsWatcher(directory = getClipsPath()) {
  const clipsDir = resolve(directory)
  if (clipsWatcher && watchedClipsPath === clipsDir) return
  stopClipsWatcher()

  console.log(`[ClipsWatcher] Watching for new clips in: ${clipsDir}`)
  logThumbnail(`Starting clips watcher on: ${clipsDir}`)

  // Track files being written (recording in progress)
  const watcher = chokidar.watch(clipsDir, {
    ignored: /(^|[\/\\])\../, // Ignore hidden files
    persistent: true,
    depth: 0,
    ignoreInitial: true, // Don't fire for existing files
    awaitWriteFinish: {
      stabilityThreshold: 1000, // Wait 1s for file size to stabilize (recording complete)
      pollInterval: 200,
    },
  })
  clipsWatcher = watcher
  watchedClipsPath = clipsDir

  watcher.on('add', async (filePath: string) => {
    // Only process .mp4 files
    if (clipsWatcher !== watcher || !filePath.endsWith('.mp4')) return

    const filename = basename(filePath)

    if (!suppressFileWatcher) {
      BrowserWindow.getAllWindows().forEach(window => {
        window.webContents.send('clips:new', { filename, path: filePath })
      })
    }

    const clipId = filename.slice(0, -4)
    try {
      await generateClipThumbnail(clipId, filePath)
    } catch (error) {
      logThumbnail(`Thumbnail failed: ${filename}: ${String(error)}`)
    }
  })

  watcher.on('unlink', (filePath: string) => {
    if (clipsWatcher !== watcher || !filePath.endsWith('.mp4') || suppressFileWatcher) return

    const filename = basename(filePath)
    BrowserWindow.getAllWindows().forEach(window => {
      window.webContents.send('clips:removed', { filename })
    })
  })

  watcher.on('error', error => {
    console.error('[ClipsWatcher] Error:', error)
    logThumbnail(`[Watcher] Error: ${error}`)
  })
}

function stopClipsWatcher() {
  if (clipsWatcher) {
    const watcher = clipsWatcher
    clipsWatcher = null
    watchedClipsPath = null
    void watcher.close().catch(error => console.error('[ClipsWatcher] Failed to close:', error))
    console.log('[ClipsWatcher] Stopped')
  }
}

type HttpTextResponse = {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

type YouTubePrivacy = 'private' | 'unlisted' | 'public'

const encodeFormBody = (params: Record<string, string>): string => {
  return Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
}

const parseJsonSafe = <T>(raw: string): T | null => {
  if (!raw.trim()) {
    return null
  }

  try {
    return JSON.parse(raw) as T
  } catch {
    return null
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

const performHttpRequest = async (
  method: 'GET' | 'POST' | 'PUT',
  urlString: string,
  headers: Record<string, string | number> = {},
  body?: string | Buffer,
  timeoutMs = 60_000
): Promise<HttpTextResponse> => {
  const url = new URL(urlString)

  return await new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8'),
          })
        })
      }
    )

    req.on('error', reject)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`))
    })

    if (body) {
      req.write(body)
    }

    req.end()
  })
}

const uploadFileToUrl = async (
  uploadUrl: string,
  filePath: string,
  headers: Record<string, string | number>,
  timeoutMs = 10 * 60_000,
  startByte = 0
): Promise<HttpTextResponse> => {
  const stats = await stat(filePath)
  if (stats.size <= 0) {
    throw new Error('Cannot upload empty file to YouTube.')
  }

  if (startByte < 0 || startByte >= stats.size) {
    throw new Error(`Invalid upload offset (${startByte}) for file size ${stats.size}.`)
  }

  const safeStartByte = startByte
  const remainingBytes = stats.size - safeStartByte
  const url = new URL(uploadUrl)

  return await new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        method: 'PUT',
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        headers: {
          ...headers,
          'Content-Length': remainingBytes,
          'Content-Range': `bytes ${safeStartByte}-${stats.size - 1}/${stats.size}`,
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8'),
          })
        })
      }
    )

    req.on('error', reject)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Upload timed out after ${timeoutMs}ms`))
    })

    const stream = createReadStream(filePath, { start: safeStartByte })
    stream.on('error', error => {
      req.destroy(error)
      reject(error)
    })
    stream.pipe(req)
  })
}

type ShareTemplateContext = {
  clip_name: string
  filename: string
  date: string
  time: string
}

const getShareTemplateContext = (filePath: string): ShareTemplateContext => {
  const filename = basename(filePath)
  const clipName = filename.replace(/\.[^.]+$/, '')
  const now = new Date()

  return {
    clip_name: clipName,
    filename,
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 8),
  }
}

const renderShareTemplate = (template: string, context: ShareTemplateContext): string => {
  if (!template.trim()) {
    return ''
  }

  return template.replace(
    /\{(clip_name|filename|date|time)\}/g,
    (_, key: keyof ShareTemplateContext) => {
      return context[key] || ''
    }
  )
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

  const resolvedPath = resolve(candidatePath)
  const exportedClipsRoot = resolve(join(getClipsPath(), 'exported-clips'))

  let canonicalExportedClipsRoot: string
  try {
    canonicalExportedClipsRoot = await fsRealpath(exportedClipsRoot)
  } catch {
    return {
      valid: false,
      error: 'Exported clips directory is unavailable.',
    }
  }

  let canonicalCandidatePath: string
  try {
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

  if (!canonicalCandidatePath.toLowerCase().endsWith('.mp4')) {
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

const isValidDiscordWebhookUrl = (candidate: string): boolean => {
  try {
    const parsed = new URL(candidate)
    const hostname = parsed.hostname.toLowerCase()
    const isDiscordHost =
      hostname === 'discord.com' ||
      hostname === 'discordapp.com' ||
      hostname.endsWith('.discord.com')

    return (
      parsed.protocol === 'https:' && isDiscordHost && parsed.pathname.startsWith('/api/webhooks/')
    )
  } catch {
    return false
  }
}

const sanitizeMultipartFilename = (fileName: string): string => {
  const sanitized = fileName
    .replace(/[\r\n\0]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[_\-.]+/, '')
    .replace(/[_\-.]+$/, '')

  return sanitized || 'clip.mp4'
}

const ALLOWED_EXTERNAL_HOSTS = [
  'discord.com',
  'google.com',
  'googleapis.com',
  'support.discord.com',
  'youtube.com',
]

const validateExternalUrl = (
  candidateUrl: string
): { valid: true; url: string } | { valid: false; error: string } => {
  if (typeof candidateUrl !== 'string' || !candidateUrl.trim()) {
    return {
      valid: false,
      error: 'invalid URL',
    }
  }

  let parsed: URL
  try {
    parsed = new URL(candidateUrl.trim())
  } catch {
    return {
      valid: false,
      error: 'invalid-url',
    }
  }

  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return {
      valid: false,
      error: 'disallowed-url',
    }
  }

  const hostname = parsed.hostname.toLowerCase()
  const hostAllowed = ALLOWED_EXTERNAL_HOSTS.some(
    allowedHost => hostname === allowedHost || hostname.endsWith(`.${allowedHost}`)
  )

  if (!hostAllowed) {
    return {
      valid: false,
      error: 'disallowed-url',
    }
  }

  return {
    valid: true,
    url: parsed.toString(),
  }
}
type DiscordWebhookMessage = {
  id?: string
  channel_id?: string
  attachments?: Array<{ url?: string }>
}

const uploadToDiscord = async (
  webhookUrl: string,
  filePath: string,
  message: string
): Promise<{ messageId?: string; messageUrl?: string; attachmentUrl?: string }> => {
  const url = new URL(webhookUrl)
  url.searchParams.set('wait', 'true')

  const fileName = sanitizeMultipartFilename(basename(filePath))
  const fileStats = await stat(filePath)
  const boundary = `----ClipVaultBoundary${Date.now()}`

  const payload = {
    content: message.slice(0, 2000),
  }

  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="payload_json"\r\n\r\n` +
      `${JSON.stringify(payload)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files[0]"; filename="${fileName}"\r\n` +
      `Content-Type: video/mp4\r\n\r\n`,
    'utf-8'
  )
  const ending = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8')
  const contentLength = preamble.byteLength + fileStats.size + ending.byteLength

  const response = await new Promise<HttpTextResponse>((resolve, reject) => {
    const req = httpsRequest(
      {
        method: 'POST',
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': contentLength,
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8'),
          })
        })
      }
    )

    req.on('error', reject)
    req.setTimeout(60_000, () => {
      req.destroy(new Error('Discord upload request timed out after 60000ms'))
    })

    req.write(preamble)
    const fileStream = createReadStream(filePath)
    fileStream.on('error', error => {
      req.destroy(error)
    })
    fileStream.on('end', () => {
      req.end(ending)
    })
    fileStream.pipe(req, { end: false })
  })

  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`Discord upload failed (${response.statusCode}): ${response.body}`)
  }

  const payloadResult = parseJsonSafe<DiscordWebhookMessage>(response.body)
  const attachmentUrl = payloadResult?.attachments?.[0]?.url
  const messageId = payloadResult?.id
  const channelId = payloadResult?.channel_id
  const messageUrl =
    messageId && channelId
      ? `https://discord.com/channels/@me/${channelId}/${messageId}`
      : undefined

  return {
    messageId,
    messageUrl,
    attachmentUrl,
  }
}

type YouTubeChannelResponse = {
  items?: Array<{
    id?: string
    snippet?: {
      title?: string
    }
  }>
}

type YouTubeTokenResponse = {
  access_token?: string
  expires_in?: number
  refresh_token?: string
  error?: string
  error_description?: string
}

type YouTubeDeviceAuthSession = {
  mode: YouTubeAuthMode
  clientId: string
  clientSecret: string
  expiresAt: number
}

const youtubeDeviceAuthSessions = new Map<string, YouTubeDeviceAuthSession>()
const youtubeDeviceAuthSessionCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

const clearYouTubeDeviceAuthCleanupTimer = (deviceCode: string): void => {
  const existingTimer = youtubeDeviceAuthSessionCleanupTimers.get(deviceCode)
  if (existingTimer) {
    clearTimeout(existingTimer)
    youtubeDeviceAuthSessionCleanupTimers.delete(deviceCode)
  }
}

const removeYouTubeDeviceAuthSession = (deviceCode: string): void => {
  youtubeDeviceAuthSessions.delete(deviceCode)
  clearYouTubeDeviceAuthCleanupTimer(deviceCode)
}

const scheduleYouTubeDeviceAuthSessionCleanup = (deviceCode: string, expiresAt: number): void => {
  clearYouTubeDeviceAuthCleanupTimer(deviceCode)

  const delayMs = Math.max(0, expiresAt - Date.now())
  const cleanupTimer = setTimeout(() => {
    youtubeDeviceAuthSessions.delete(deviceCode)
    youtubeDeviceAuthSessionCleanupTimers.delete(deviceCode)
  }, delayMs)

  cleanupTimer.unref?.()
  youtubeDeviceAuthSessionCleanupTimers.set(deviceCode, cleanupTimer)
}

const fetchYouTubeChannel = async (accessToken: string) => {
  const response = await performHttpRequest(
    'GET',
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    {
      Authorization: `Bearer ${accessToken}`,
    }
  )

  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`Failed to fetch YouTube channel (${response.statusCode})`)
  }

  const payload = parseJsonSafe<YouTubeChannelResponse>(response.body)
  const firstChannel = payload?.items?.[0]

  return {
    channelId: firstChannel?.id || '',
    channelTitle: firstChannel?.snippet?.title || 'Connected account',
  }
}

const refreshYouTubeAccessToken = async (
  settings: NormalizedSettings
): Promise<{ accessToken: string; updatedSettings: NormalizedSettings }> => {
  const credentials = resolveYouTubeCredentials(settings)
  const refreshToken = settings.social.youtube.refresh_token.trim()

  if (!refreshToken) {
    throw new Error('YouTube is not configured. Connect your account in Settings first.')
  }

  const body = encodeFormBody({
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })

  const tokenResponse = await performHttpRequest(
    'POST',
    'https://oauth2.googleapis.com/token',
    {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    },
    body
  )

  const tokenPayload = parseJsonSafe<YouTubeTokenResponse>(tokenResponse.body)

  if (
    tokenResponse.statusCode < 200 ||
    tokenResponse.statusCode >= 300 ||
    !tokenPayload?.access_token
  ) {
    const reason = tokenPayload?.error_description || tokenPayload?.error || tokenResponse.body
    throw new Error(`Failed to refresh YouTube token: ${reason}`)
  }

  const nextSettings = normalizeSettings(settings, true)
  nextSettings.social.youtube.access_token = tokenPayload.access_token
  nextSettings.social.youtube.token_expiry = Date.now() + (tokenPayload.expires_in || 3600) * 1000
  await persistNormalizedSettings(nextSettings)

  return {
    accessToken: tokenPayload.access_token,
    updatedSettings: nextSettings,
  }
}

const ensureYouTubeAccessToken = async (): Promise<{
  accessToken: string
  settings: NormalizedSettings
}> => {
  const settings = await readNormalizedSettings()
  const currentToken = settings.social.youtube.access_token
  const tokenExpiry = settings.social.youtube.token_expiry

  if (currentToken && tokenExpiry > Date.now() + 60_000) {
    return {
      accessToken: currentToken,
      settings,
    }
  }

  const refreshed = await refreshYouTubeAccessToken(settings)
  return {
    accessToken: refreshed.accessToken,
    settings: refreshed.updatedSettings,
  }
}

const isRetryableYouTubeUploadStatus = (statusCode: number): boolean => {
  return statusCode === 308 || statusCode === 429 || statusCode >= 500
}

const getYouTubeUploadRetryDelayMs = (attempt: number): number => {
  const baseDelayMs = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 10_000)
  const jitterMs = Math.floor(Math.random() * 250)
  return baseDelayMs + jitterMs
}

type YouTubeUploadResumeState = {
  nextByte: number
  completedResponse?: HttpTextResponse
}

const queryYouTubeUploadResumeState = async (
  uploadUrl: string,
  accessToken: string,
  totalSize: number
): Promise<YouTubeUploadResumeState> => {
  try {
    const response = await performHttpRequest(
      'PUT',
      uploadUrl,
      {
        Authorization: `Bearer ${accessToken}`,
        'Content-Length': 0,
        'Content-Range': `bytes */${totalSize}`,
      },
      undefined,
      30_000
    )

    if (response.statusCode >= 200 && response.statusCode < 300) {
      return {
        nextByte: totalSize,
        completedResponse: response,
      }
    }

    if (response.statusCode !== 308) {
      return { nextByte: 0 }
    }

    const rangeHeader = response.headers.range
    const rangeValue = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader
    const rangeMatch = typeof rangeValue === 'string' ? /bytes=0-(\d+)/i.exec(rangeValue) : null

    if (!rangeMatch) {
      return { nextByte: 0 }
    }

    const uploadedLastByte = Number.parseInt(rangeMatch[1], 10)
    if (!Number.isFinite(uploadedLastByte)) {
      return { nextByte: 0 }
    }

    return {
      nextByte: Math.max(0, Math.min(uploadedLastByte + 1, totalSize)),
    }
  } catch {
    return { nextByte: 0 }
  }
}

const uploadToYouTube = async (
  accessToken: string,
  filePath: string,
  details: {
    title: string
    description: string
    privacy: YouTubePrivacy
    tags: string[]
  }
): Promise<{ videoId: string; videoUrl: string }> => {
  const fileStats = await stat(filePath)
  const metadataBody = JSON.stringify({
    snippet: {
      title: details.title.slice(0, 100),
      description: details.description.slice(0, 5000),
      tags: details.tags,
      categoryId: '20',
    },
    status: {
      privacyStatus: details.privacy,
    },
  })

  const initResponse = await performHttpRequest(
    'POST',
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': Buffer.byteLength(metadataBody),
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': fileStats.size,
    },
    metadataBody
  )

  const locationHeader = initResponse.headers.location
  const uploadUrl = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader

  if (initResponse.statusCode < 200 || initResponse.statusCode >= 300 || !uploadUrl) {
    throw new Error(
      `Failed to initialize YouTube upload (${initResponse.statusCode}): ${initResponse.body}`
    )
  }

  let uploadResponse: HttpTextResponse | null = null
  let resumeStartByte = 0
  const maxUploadAttempts = 4

  for (let attempt = 1; attempt <= maxUploadAttempts; attempt += 1) {
    try {
      uploadResponse = await uploadFileToUrl(
        uploadUrl,
        filePath,
        {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'video/mp4',
        },
        10 * 60_000,
        resumeStartByte
      )
    } catch (error) {
      if (attempt >= maxUploadAttempts) {
        throw error
      }

      const resumeState = await queryYouTubeUploadResumeState(
        uploadUrl,
        accessToken,
        fileStats.size
      )
      if (resumeState.completedResponse) {
        uploadResponse = resumeState.completedResponse
        break
      }

      if (resumeState.nextByte >= fileStats.size) {
        throw new Error(
          'YouTube upload session reports completion without returning a final response. Please retry the upload.'
        )
      }

      if (resumeState.nextByte > 0) {
        resumeStartByte = resumeState.nextByte
      }

      const retryDelayMs = getYouTubeUploadRetryDelayMs(attempt)
      await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      continue
    }

    if (uploadResponse.statusCode >= 200 && uploadResponse.statusCode < 300) {
      break
    }

    if (
      !isRetryableYouTubeUploadStatus(uploadResponse.statusCode) ||
      attempt >= maxUploadAttempts
    ) {
      throw new Error(
        `Failed to upload to YouTube (${uploadResponse.statusCode}): ${uploadResponse.body}`
      )
    }

    const resumeState = await queryYouTubeUploadResumeState(uploadUrl, accessToken, fileStats.size)
    if (resumeState.completedResponse) {
      uploadResponse = resumeState.completedResponse
      break
    }

    if (resumeState.nextByte >= fileStats.size) {
      throw new Error(
        'YouTube upload session reports completion without returning a final response. Please retry the upload.'
      )
    }

    if (resumeState.nextByte > 0) {
      resumeStartByte = resumeState.nextByte
    }

    const retryDelayMs = getYouTubeUploadRetryDelayMs(attempt)
    await new Promise(resolve => setTimeout(resolve, retryDelayMs))
  }

  if (!uploadResponse) {
    throw new Error('YouTube upload failed before receiving a server response.')
  }

  if (uploadResponse.statusCode < 200 || uploadResponse.statusCode >= 300) {
    throw new Error(
      `Failed to upload to YouTube (${uploadResponse.statusCode}): ${uploadResponse.body}`
    )
  }

  const uploadPayload = parseJsonSafe<{ id?: string }>(uploadResponse.body)
  if (!uploadPayload?.id) {
    throw new Error('YouTube upload completed but no video ID was returned')
  }

  return {
    videoId: uploadPayload.id,
    videoUrl: `https://www.youtube.com/watch?v=${uploadPayload.id}`,
  }
}

// Keep reference to export preview window
let exportPreviewWindow: BrowserWindow | null = null
let exportPreviewCreationQueue: Promise<void> = Promise.resolve()

// Create export preview window
async function createExportPreviewWindow(filePath: string) {
  const pathValidation = await validateExportSharePath(filePath)
  if (!pathValidation.valid) {
    throw new Error(pathValidation.error)
  }

  const safeFilePath = pathValidation.filePath

  // Close existing preview window if open
  if (exportPreviewWindow && !exportPreviewWindow.isDestroyed()) {
    exportPreviewWindow.close()
  }

  exportPreviewWindow = new BrowserWindow({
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
      webSecurity: true,
      preload: join(__dirname, 'exportPreviewPreload.js'),
    },
  })

  // Remove menu bar from popup
  exportPreviewWindow.setMenu(null)

  // Handle preview window crashes
  exportPreviewWindow.webContents.on('render-process-gone', () => {
    console.error('Preview window crashed')
    exportPreviewWindow?.close()
    exportPreviewWindow = null
  })

  // Convert file path to clipvault protocol URL
  const filename = safeFilePath.split('\\').pop() || ''
  // Use 'exported' protocol for files in exported-clips directory
  const isExported = safeFilePath.includes('exported-clips')
  const videoUrl = `clipvault://${isExported ? 'exported' : 'clip'}/${encodeURIComponent(filename)}`
  const escapedFilePath = safeFilePath
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')

  const htmlContent = renderHtmlTemplate(exportPreviewTemplate, {
    VIDEO_URL: videoUrl,
    ESCAPED_FILE_PATH: escapedFilePath,
  })

  exportPreviewWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlContent))

  exportPreviewWindow.on('closed', () => {
    exportPreviewWindow = null
  })
}

ipcMain.on('export:startDrag', async (event, data: unknown) => {
  if (!exportPreviewWindow || event.sender !== exportPreviewWindow.webContents) {
    return
  }

  const filePath = typeof data === 'string' ? data : ''
  const pathValidation = await validateExportSharePath(filePath)
  if (!pathValidation.valid) {
    console.warn('Rejected export drag request:', pathValidation.error)
    return
  }

  try {
    let dragIcon: Electron.NativeImage | undefined
    if (existsSync(dragIconPath)) {
      dragIcon = nativeImage.createFromPath(dragIconPath)
    }

    event.sender.startDrag({
      file: pathValidation.filePath,
      icon: dragIcon || nativeImage.createEmpty(),
    })
  } catch (error) {
    console.error('Error starting drag:', error)
  }
})

ipcMain.on('export:openFolder', async (event, data: unknown) => {
  if (!exportPreviewWindow || event.sender !== exportPreviewWindow.webContents) {
    return
  }

  const filePath = typeof data === 'string' ? data : ''
  const pathValidation = await validateExportSharePath(filePath)
  if (!pathValidation.valid) {
    console.warn('Rejected open-folder request:', pathValidation.error)
    return
  }

  const folderPath = dirname(pathValidation.filePath)
  void shell.openPath(folderPath)
})

ipcMain.handle('system:openExternal', async (_, targetUrl: string) => {
  const validation = validateExternalUrl(targetUrl)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error,
    }
  }

  try {
    await shell.openExternal(validation.url)
    return { success: true }
  } catch (error) {
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('social:discord:testWebhook', async (_, webhookUrl: string) => {
  try {
    const sanitizedWebhook = webhookUrl.trim()
    if (!sanitizedWebhook) {
      return { success: false, error: 'Webhook URL is required' }
    }

    if (!isValidDiscordWebhookUrl(sanitizedWebhook)) {
      return {
        success: false,
        error: 'Enter a valid Discord webhook URL (https://discord.com/api/webhooks/...)',
      }
    }

    const url = new URL(sanitizedWebhook)
    url.searchParams.set('wait', 'true')
    const body = JSON.stringify({
      content: 'ClipVault test message: webhook connected successfully.',
    })

    const response = await performHttpRequest(
      'POST',
      url.toString(),
      {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body
    )

    if (response.statusCode < 200 || response.statusCode >= 300) {
      return {
        success: false,
        error: `Discord webhook test failed (${response.statusCode}): ${response.body}`,
      }
    }

    return { success: true }
  } catch (error) {
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('social:youtube:getProviderInfo', async () => {
  try {
    const settings = await readNormalizedSettings()
    const info = getYouTubeProviderInfo(settings)
    return {
      success: true,
      ...info,
    }
  } catch (error) {
    return {
      success: false,
      error: String(error),
      managedAvailable: false,
      activeMode: 'custom' as const,
      recommendedMode: 'custom' as const,
    }
  }
})

ipcMain.handle(
  'social:youtube:startDeviceAuth',
  async (_, params: { mode?: YouTubeAuthMode; clientId?: string; clientSecret?: string } = {}) => {
    try {
      const settings = await readNormalizedSettings()
      const credentials = resolveYouTubeCredentials(settings, params.mode, {
        clientId: params.clientId,
        clientSecret: params.clientSecret,
      })

      const body = encodeFormBody({
        client_id: credentials.clientId,
        scope:
          'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
      })

      const response = await performHttpRequest(
        'POST',
        'https://oauth2.googleapis.com/device/code',
        {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
        body
      )

      const payload = parseJsonSafe<{
        device_code?: string
        user_code?: string
        verification_uri?: string
        verification_url?: string
        expires_in?: number
        interval?: number
        error?: string
        error_description?: string
      }>(response.body)

      if (response.statusCode < 200 || response.statusCode >= 300 || !payload?.device_code) {
        return {
          success: false,
          error:
            payload?.error_description ||
            payload?.error ||
            `Failed to start YouTube auth (${response.statusCode})`,
        }
      }

      const sessionExpiresAt = Date.now() + (payload.expires_in || 1800) * 1000

      youtubeDeviceAuthSessions.set(payload.device_code, {
        mode: credentials.mode,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        expiresAt: sessionExpiresAt,
      })
      scheduleYouTubeDeviceAuthSessionCleanup(payload.device_code, sessionExpiresAt)

      return {
        success: true,
        mode: credentials.mode,
        deviceCode: payload.device_code,
        userCode: payload.user_code,
        verificationUrl:
          payload.verification_url || payload.verification_uri || 'https://google.com/device',
        expiresInSeconds: payload.expires_in || 1800,
        intervalSeconds: payload.interval || 5,
      }
    } catch (error) {
      return {
        success: false,
        error: String(error),
      }
    }
  }
)

ipcMain.handle('social:youtube:pollDeviceAuth', async (_, params: { deviceCode: string }) => {
  try {
    const deviceCode = params.deviceCode.trim()

    if (!deviceCode) {
      return {
        success: false,
        error: 'Device code is required.',
      }
    }

    const authSession = youtubeDeviceAuthSessions.get(deviceCode)
    if (!authSession) {
      return {
        success: false,
        error: 'YouTube authorization session not found. Start connect again.',
      }
    }

    if (Date.now() > authSession.expiresAt) {
      removeYouTubeDeviceAuthSession(deviceCode)
      return {
        success: false,
        error: 'YouTube authorization expired. Start connect again.',
      }
    }

    const body = encodeFormBody({
      client_id: authSession.clientId,
      client_secret: authSession.clientSecret,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })

    const response = await performHttpRequest(
      'POST',
      'https://oauth2.googleapis.com/token',
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      body
    )

    const payload = parseJsonSafe<YouTubeTokenResponse>(response.body)

    if (payload?.error === 'authorization_pending') {
      return { success: false, pending: true }
    }

    if (payload?.error === 'slow_down') {
      return { success: false, pending: true, intervalSeconds: 10 }
    }

    if (payload?.error) {
      removeYouTubeDeviceAuthSession(deviceCode)
      return {
        success: false,
        error: payload.error_description || payload.error,
      }
    }

    if (!payload?.access_token) {
      removeYouTubeDeviceAuthSession(deviceCode)
      return {
        success: false,
        error: 'No access token returned from YouTube OAuth.',
      }
    }

    if (!payload.refresh_token) {
      removeYouTubeDeviceAuthSession(deviceCode)
      return {
        success: false,
        error:
          'No refresh token returned from YouTube OAuth. Revoke ClipVault access in Google Account and try connecting again.',
      }
    }

    const channel = await fetchYouTubeChannel(payload.access_token)
    const settings = await readNormalizedSettings()
    settings.social.youtube.auth_mode = authSession.mode
    if (authSession.mode === 'custom') {
      settings.social.youtube.client_id = authSession.clientId
      settings.social.youtube.client_secret = authSession.clientSecret
    }
    settings.social.youtube.access_token = payload.access_token
    settings.social.youtube.refresh_token = payload.refresh_token
    settings.social.youtube.token_expiry = Date.now() + (payload.expires_in || 3600) * 1000
    settings.social.youtube.channel_id = channel.channelId
    settings.social.youtube.channel_title = channel.channelTitle

    await persistNormalizedSettings(settings)
    removeYouTubeDeviceAuthSession(deviceCode)

    return {
      success: true,
      mode: authSession.mode,
      channelId: channel.channelId,
      channelTitle: channel.channelTitle,
    }
  } catch (error) {
    return {
      success: false,
      error: String(error),
    }
  }
})

ipcMain.handle('social:youtube:disconnect', async () => {
  try {
    youtubeDeviceAuthSessions.clear()
    for (const cleanupTimer of youtubeDeviceAuthSessionCleanupTimers.values()) {
      clearTimeout(cleanupTimer)
    }
    youtubeDeviceAuthSessionCleanupTimers.clear()
    const settings = await readNormalizedSettings()
    settings.social.youtube.access_token = ''
    settings.social.youtube.refresh_token = ''
    settings.social.youtube.token_expiry = 0
    settings.social.youtube.channel_id = ''
    settings.social.youtube.channel_title = ''
    await persistNormalizedSettings(settings)

    return {
      success: true,
    }
  } catch (error) {
    return {
      success: false,
      error: String(error),
    }
  }
})

ipcMain.handle('social:shareDiscord', async (_, params: { filePath: string; message?: string }) => {
  try {
    const pathValidation = await validateExportSharePath(params?.filePath)
    if (!pathValidation.valid) {
      return {
        success: false,
        error: pathValidation.error,
      }
    }

    if (!existsSync(pathValidation.filePath)) {
      return {
        success: false,
        error: 'Export file not found.',
      }
    }

    const settings = await readNormalizedSettings()
    const webhookUrl = settings.social.discord.webhook_url
    if (!webhookUrl) {
      return {
        success: false,
        error: 'Discord webhook is not configured. Add it in Settings > Social Sharing.',
      }
    }

    if (!isValidDiscordWebhookUrl(webhookUrl)) {
      return {
        success: false,
        error: 'Configured Discord webhook URL is invalid. Update it in Settings.',
      }
    }

    const context = getShareTemplateContext(pathValidation.filePath)
    const defaultMessage = renderShareTemplate(
      settings.social.discord.default_message_template,
      context
    )
    const finalMessage =
      (typeof params.message === 'string' && params.message.trim()) ||
      defaultMessage ||
      `New clip from ClipVault: ${context.clip_name}`

    const upload = await uploadToDiscord(webhookUrl, pathValidation.filePath, finalMessage)
    return {
      success: true,
      ...upload,
    }
  } catch (error) {
    return {
      success: false,
      error: String(error),
    }
  }
})

ipcMain.handle(
  'social:shareYouTube',
  async (
    _,
    params: {
      filePath: string
      title?: string
      description?: string
      privacy?: YouTubePrivacy
      tags?: string[]
    }
  ) => {
    try {
      const pathValidation = await validateExportSharePath(params?.filePath)
      if (!pathValidation.valid) {
        return {
          success: false,
          error: pathValidation.error,
        }
      }

      if (!existsSync(pathValidation.filePath)) {
        return {
          success: false,
          error: 'Export file not found.',
        }
      }

      const { accessToken, settings } = await ensureYouTubeAccessToken()
      const context = getShareTemplateContext(pathValidation.filePath)

      const defaultTitle = renderShareTemplate(
        settings.social.youtube.default_title_template,
        context
      )
      const defaultDescription = settings.social.youtube.default_description
      const rawPrivacy = params.privacy || settings.social.youtube.default_privacy
      const allowedPrivacy: YouTubePrivacy[] = ['private', 'unlisted', 'public']
      const privacy: YouTubePrivacy = allowedPrivacy.includes(rawPrivacy as YouTubePrivacy)
        ? (rawPrivacy as YouTubePrivacy)
        : 'unlisted'

      const tagsInput = Array.isArray(params.tags)
        ? params.tags
        : settings.social.youtube.default_tags
      const tags = tagsInput
        .filter((tag): tag is string => typeof tag === 'string')
        .map(tag => tag.trim())
        .filter(Boolean)
        .slice(0, 15)

      const upload = await uploadToYouTube(accessToken, pathValidation.filePath, {
        title: (params.title || defaultTitle || context.clip_name).trim(),
        description: (params.description || defaultDescription || '').trim(),
        privacy,
        tags,
      })

      return {
        success: true,
        videoId: upload.videoId,
        videoUrl: upload.videoUrl,
      }
    } catch (error) {
      return {
        success: false,
        error: String(error),
      }
    }
  }
)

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

    await waitForStableFileSize(canonicalVideoPath)
    signal.throwIfAborted()
    // Get video metadata to check audio tracks
    const metadata = await new Promise<ffmpeg.FfprobeData>((resolve, reject) => {
      ffmpeg.ffprobe(canonicalVideoPath, (err, data) => {
        if (err) reject(err)
        else resolve(data)
      })
    })

    const audioStreams = metadata.streams.filter(s => s.codec_type === 'audio')
    const maxTracks = Math.min(audioStreams.length, 6)
    results.trackCount = maxTracks
    signal.throwIfAborted()

    const targetTracks = requestedIndices
      ? requestedIndices.filter(track => track >= 1 && track <= maxTracks)
      : Array.from({ length: maxTracks }, (_, idx) => idx + 1)

    const extractTrack = async (streamIndex: number, outputPath: string): Promise<void> => {
      signal.throwIfAborted()
      const partialPath = outputPath.replace(/\.m4a$/, '.partial.m4a')
      try {
        await new Promise<void>((resolve, reject) => {
          const copy = audioStreams[streamIndex].codec_name === 'aac'
          const command = ffmpeg(canonicalVideoPath).outputOptions([
            `-map 0:a:${streamIndex}`,
            '-vn',
            '-copyts',
            '-start_at_zero',
            ...(copy ? ['-c:a copy'] : ['-c:a aac', '-b:a 128k', '-threads 1']),
            '-movflags +faststart',
          ])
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
          command.save(partialPath)
        })
        signal.throwIfAborted()
        await deleteIfExists(outputPath)
        await rename(partialPath, outputPath)
      } finally {
        await deleteIfExists(partialPath)
      }
    }

    for (const track of targetTracks) {
      const cachePath = ensureSafeClipAudioCachePath(clipId, track)
      if (forceReextract || !existsSync(cachePath)) {
        await extractTrack(track - 1, cachePath)
      }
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
    if (deletingClips.has(clipId)) return { error: 'Clip is being deleted.' }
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
        clipPath,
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

      // Probe actual audio stream count so we never map out-of-range streams.
      const probedStreamCount = await new Promise<number>(resolveProbe => {
        ffmpeg.ffprobe(clipPath, (err, data) => {
          if (err || !data?.streams) {
            resolveProbe(6)
            return
          }
          resolveProbe(data.streams.filter(s => s.codec_type === 'audio').length)
        })
      })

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
                volume: Number.isFinite(t.volume) ? Math.max(0, Math.min(2, t.volume)) : 1.0,
              }))
              .filter(t => t.volume > 0)
          : [
              ...(audioTrack1 && probedStreamCount >= 1 && vol1 > 0
                ? [{ streamIndex: 0, volume: Math.max(0, Math.min(2, vol1)) }]
                : []),
              ...(audioTrack2 && probedStreamCount >= 2 && vol2 > 0
                ? [{ streamIndex: 1, volume: Math.max(0, Math.min(2, vol2)) }]
                : []),
            ]

      // Create exported-clips directory if it doesn't exist
      const exportedClipsPath = join(getClipsPath(), 'exported-clips')
      if (!existsSync(exportedClipsPath)) {
        await mkdir(exportedClipsPath, { recursive: true })
      }

      // Build full output path
      const outputPath = join(exportedClipsPath, exportFilename)

      // Calculate a conservative bitrate budget when an upper size is requested.
      let videoBitrate: number | null = null
      let audioBitrate = 128
      let useTargetSize = false
      let targetSizeBytes: number | null = null
      if (typeof targetSizeMB === 'number' && targetSizeMB > 0 && duration > 0) {
        targetSizeBytes = Math.floor(targetSizeMB * 1024 * 1024)
        const totalBitrate = Math.floor((targetSizeBytes * 8 * 0.88) / duration / 1000)
        const hasAudio = requestedAudioTracks.length > 0
        audioBitrate = !hasAudio ? 0 : totalBitrate >= 900 ? 128 : totalBitrate >= 500 ? 96 : 64
        videoBitrate = Math.max(totalBitrate - audioBitrate, 100)
        useTargetSize = true
        console.log(
          `Target size: ${targetSizeMB}MB, Duration: ${duration}s, Video bitrate: ${videoBitrate}kbps, Audio bitrate: ${audioBitrate}kbps`
        )
      }

      // AV1 is offered for compressed sharing exports. Original mode remains a
      // stream copy so users never pay for an unexpected transcode.
      const outputVideoCodec: 'h264' | 'av1' =
        useTargetSize && exportCodec === 'av1' ? 'av1' : 'h264'
      const needsReencode = useTargetSize || !!exportFps || !!exportResolution
      const settings = await readNormalizedSettings()
      let selectedEncoder: 'nvenc' | 'x264' =
        outputVideoCodec === 'av1'
          ? 'nvenc'
          : needsReencode && settings.video.encoder !== 'x264'
            ? 'nvenc'
            : 'x264'

      const removePartialOutput = async () => {
        if (existsSync(outputPath)) {
          await fsUnlinkAsync(outputPath)
        }
      }

      const runExport = (encoder: 'nvenc' | 'x264', requestedVideoBitrate: number | null) =>
        new Promise<void>((resolve, reject) => {
          const command = ffmpeg(clipPath).seekInput(trimStart).duration(duration)

          // Build video filter chain for fps/resolution changes
          const videoFilters: string[] = []
          if (exportResolution) {
            const [w, h] = exportResolution.split('x')
            if (w && h && !isNaN(Number(w)) && !isNaN(Number(h))) {
              videoFilters.push(
                `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`
              )
            }
          }
          if (exportFps) {
            videoFilters.push(`fps=${exportFps}`)
          }

          const hasVideoFilters = videoFilters.length > 0
          const needsMultiAudioMix = requestedAudioTracks.length >= 2

          // Configure video encoding
          if (useTargetSize && requestedVideoBitrate) {
            if (encoder === 'nvenc') {
              command.videoCodec(outputVideoCodec === 'av1' ? 'av1_nvenc' : 'h264_nvenc')
              command.outputOptions([
                '-preset',
                'p3',
                '-tune',
                'hq',
                '-rc',
                'vbr',
                '-b:v',
                `${requestedVideoBitrate}k`,
                '-maxrate',
                `${requestedVideoBitrate}k`,
                '-bufsize',
                `${requestedVideoBitrate * 2}k`,
                '-pix_fmt',
                'yuv420p',
              ])
              if (outputVideoCodec === 'av1') {
                command.outputOptions(['-tag:v', 'av01'])
              }
            } else {
              command.videoCodec('libx264')
              command.outputOptions([
                '-b:v',
                `${requestedVideoBitrate}k`,
                '-maxrate',
                `${Math.floor(requestedVideoBitrate * 1.15)}k`,
                '-bufsize',
                `${requestedVideoBitrate * 2}k`,
                '-preset',
                'veryfast',
                '-threads',
                '4',
                '-pix_fmt',
                'yuv420p',
              ])
            }
          } else if (needsReencode) {
            if (encoder === 'nvenc') {
              command.videoCodec('h264_nvenc')
              command.outputOptions([
                '-preset',
                'p3',
                '-tune',
                'hq',
                '-rc',
                'constqp',
                '-qp',
                '23',
                '-pix_fmt',
                'yuv420p',
              ])
            } else {
              command.videoCodec('libx264')
              command.outputOptions([
                '-crf',
                '18',
                '-preset',
                'veryfast',
                '-threads',
                '4',
                '-pix_fmt',
                'yuv420p',
              ])
            }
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
              `${audioBitrate || 128}k`,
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
                command.outputOptions([
                  '-map 0:v:0',
                  `-map 0:a:${single.streamIndex}`,
                  '-filter:a:0',
                  `volume=${single.volume}`,
                ])
              } else {
                command.outputOptions(['-map 0:v:0', `-map 0:a:${single.streamIndex}`])
              }
              if (useTargetSize || needsVolumeFilter) {
                command.outputOptions([
                  '-c:a',
                  'aac',
                  '-b:a',
                  `${audioBitrate || 128}k`,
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

          command
            .on('progress', progress => {
              if (mainWindow && progress.percent) {
                mainWindow.webContents.send('export:progress', { percent: progress.percent })
              }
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

      try {
        await runExport(selectedEncoder, videoBitrate)
      } catch (error) {
        if (outputVideoCodec === 'av1') {
          await removePartialOutput()
          throw new Error(
            `AV1 export requires an NVIDIA RTX 40-series or newer GPU: ${String(error)}`
          )
        }

        if (!needsReencode || selectedEncoder !== 'nvenc') {
          throw error
        }

        console.warn('NVENC export failed; retrying with capped-CPU x264:', error)
        await removePartialOutput()
        selectedEncoder = 'x264'
        await runExport(selectedEncoder, videoBitrate)
      }

      let outputStats = await stat(outputPath)
      if (useTargetSize && targetSizeBytes && videoBitrate && outputStats.size > targetSizeBytes) {
        const correctedBitrate = Math.max(
          100,
          Math.floor(videoBitrate * ((targetSizeBytes * 0.94) / outputStats.size))
        )
        console.warn(
          `Export exceeded target (${outputStats.size} > ${targetSizeBytes}); retrying at ${correctedBitrate}kbps`
        )
        await removePartialOutput()
        await runExport(selectedEncoder, correctedBitrate)
        outputStats = await stat(outputPath)
      }

      if (targetSizeBytes && outputStats.size > targetSizeBytes) {
        await removePartialOutput()
        throw new Error(
          `Unable to keep export under ${targetSizeMB}MB (encoded ${Math.ceil(outputStats.size / 1024 / 1024)}MB)`
        )
      }

      console.log(
        `Export complete: ${(outputStats.size / 1024 / 1024).toFixed(2)}MB using ${needsReencode ? `${outputVideoCodec}/${selectedEncoder}` : 'stream copy'}`
      )
      return { success: true, filePath: outputPath }
    } catch (error) {
      console.error('Failed to export clip:', error)
      throw error
    }
  }
)

// Trim clip in place - lossless stream copy, replaces original file
ipcMain.handle(
  'editor:trimInPlace',
  async (_, params: { clipId: string; clipPath: string; trimStart: number; trimEnd: number }) => {
    const { clipId, clipPath, trimStart, trimEnd } = params
    const duration = trimEnd - trimStart

    // Validate clipPath is inside the clips directory (path traversal guard)
    const resolvedClipsDir = resolve(getClipsPath())
    const resolvedClipPath = resolve(clipPath)
    const rel = relative(resolvedClipsDir, resolvedClipPath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Invalid clip path: ${clipPath} is outside clips directory`)
    }

    if (!existsSync(clipPath)) {
      throw new Error(`Clip file not found: ${clipPath}`)
    }
    if (trimStart < 0 || duration <= 0) {
      throw new Error(`Invalid trim range: ${trimStart} - ${trimEnd}`)
    }

    const tempPath = clipPath.replace(/\.mp4$/i, '.trimming.mp4')

    audioExtractionControllers.get(clipId)?.abort()
    await Promise.allSettled([activeAudioExtractions.get(clipId), pendingMetadataSaves.get(clipId)])

    // Remove stale temp file from a previous failed trim
    if (existsSync(tempPath)) {
      await fsUnlinkAsync(tempPath)
    }

    try {
      // Step 1: FFmpeg stream copy to temp file
      await new Promise<void>((resolve, reject) => {
        ffmpeg(clipPath)
          .seekInput(trimStart)
          .duration(duration)
          .outputOptions(['-map 0', '-c copy', '-avoid_negative_ts make_zero'])
          .on('progress', progress => {
            if (mainWindow && progress.percent) {
              mainWindow.webContents.send('trim:progress', { percent: progress.percent })
            }
          })
          .on('end', () => resolve())
          .on('error', err => {
            console.error('Trim error:', err)
            reject(err)
          })
          .save(tempPath)
      })

      // Step 2: Verify temp file exists and has content
      const tempStat = await stat(tempPath)
      if (tempStat.size === 0) {
        throw new Error('Trimmed file is empty')
      }

      // Step 3: Atomic swap via backup - rename original to .bak, rename temp to original
      // Suppress chokidar watcher during rename to avoid spurious clips:removed/clips:new
      const backupPath = clipPath + '.bak'
      // Guard against stale backup from a previous failed trim
      if (existsSync(backupPath)) {
        await fsUnlinkAsync(backupPath)
      }
      suppressFileWatcher = true
      try {
        await rename(clipPath, backupPath)
        try {
          await rename(tempPath, clipPath)
        } catch (renameErr) {
          // Restore backup if rename failed
          await rename(backupPath, clipPath)
          throw renameErr
        }
      } finally {
        suppressFileWatcher = false
      }

      // Post-swap: ffprobe, metadata update, and cache cleanup are non-fatal.
      // The trim file swap already succeeded, so errors here become warnings.
      let newDuration = duration
      let warning: string | undefined

      try {
        // Step 4: ffprobe for actual new duration
        newDuration = await new Promise<number>((res, rej) => {
          ffmpeg.ffprobe(clipPath, (err, metadata) => {
            if (err) {
              rej(err)
              return
            }
            res(metadata.format.duration || duration)
          })
        })

        // Step 5: Update metadata - reset trim markers and playhead
        const metadataDir = join(dirname(clipPath), 'clips-metadata')
        const metadataPath = ensureSafeClipScopedPath(metadataDir, clipId, '.json')
        if (existsSync(metadataPath)) {
          const existing: Record<string, unknown> = JSON.parse(
            await readFile(metadataPath, 'utf-8')
          )
          existing.trim = { start: 0, end: newDuration }
          existing.playheadPosition = 0
          existing.lastModified = new Date().toISOString()
          await writeFile(metadataPath, JSON.stringify(existing, null, 2))
        }
      } catch (postSwapErr) {
        console.error(`[Main] Post-swap metadata update failed for ${clipId}:`, postSwapErr)
        warning = `Trim succeeded but metadata update failed: ${postSwapErr}`
      }

      // Step 5b: Remove backup now that swap is complete
      try {
        await fsUnlinkAsync(backupPath)
      } catch {
        console.error(`[Main] Failed to remove backup: ${backupPath}`)
      }

      // Step 6: Delete cached thumbnail and all audio tracks (1..6) so they regenerate
      try {
        const thumbPath = ensureSafeClipThumbnailPath(clipId)
        if (existsSync(thumbPath)) {
          await fsUnlinkAsync(thumbPath)
        }
        for (const trackPath of getAllClipAudioCachePaths(clipId)) {
          if (existsSync(trackPath)) await fsUnlinkAsync(trackPath)
        }
      } catch (cacheErr) {
        console.error(`[Main] Failed to clean cached files for ${clipId}:`, cacheErr)
      }

      console.log(`[Main] Trim in place complete: ${clipId}, new duration: ${newDuration}s`)

      // Notify renderer to refresh this clip in the Library
      if (mainWindow) {
        mainWindow.webContents.send('clip:trimmed', { clipId, filename: basename(clipPath) })
      }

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
      // Clean up backup file if it exists
      const backupPath = clipPath + '.bak'
      if (existsSync(backupPath)) {
        try {
          // Restore backup if original is missing
          if (!existsSync(clipPath)) {
            await rename(backupPath, clipPath)
          } else {
            await fsUnlinkAsync(backupPath)
          }
        } catch {
          // ignore cleanup error
        }
      }
      console.error('Failed to trim in place:', error)
      throw error
    }
  }
)

// Clean up orphaned cache files (thumbnails/audio for clips that no longer exist)
ipcMain.handle('cleanup:orphans', async () => {
  try {
    console.log('[Main] Cleaning up orphaned cache files...')
    const result = await cleanupOrphanedCache(getClipsPath(), thumbnailsPath)
    return result
  } catch (error) {
    console.error('Failed to cleanup orphans:', error)
    return { deletedCount: 0, errors: [String(error)] }
  }
})

// Get cache storage statistics
ipcMain.handle('cleanup:stats', async () => {
  try {
    const stats = await getCacheStats(thumbnailsPath)
    return {
      ...stats,
      thumbnailSizeFormatted: formatBytes(stats.thumbnailSize),
      audioSizeFormatted: formatBytes(stats.audioSize),
      totalSizeFormatted: formatBytes(stats.totalSize),
    }
  } catch (error) {
    console.error('Failed to get cache stats:', error)
    return null
  }
})

// App lifecycle
app.whenReady().then(async () => {
  console.log('App is ready, creating window...')

  // Older upgrades could preserve the preference but lose its Windows entry.
  // Never register a development build or a portable extraction directory.
  if (app.isPackaged && !isWinUnpackedBuild && !process.env.PORTABLE_EXECUTABLE_FILE) {
    try {
      const settings = await readNormalizedSettings()
      if (settings.ui.start_with_windows) {
        const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
        const expected = `"${process.execPath}" --startup`
        if ((await readStartupRegistryValue(runKey, 'ClipVault')) !== expected) {
          await updateStartupRegistryValue(runKey, 'ClipVault', expected)
          console.info('[Startup] Restored the installed app startup entry')
        }
      }
    } catch (error) {
      console.error('[Startup] Could not restore Windows startup:', error)
    }
  }

  // Register protocol handler FIRST, before creating window
  // This ensures clipvault:// URLs can be loaded immediately when the window opens
  protocol.registerFileProtocol('clipvault', (request, callback) => {
    try {
      console.log('Protocol handler called:', request.url)
      const url = new URL(request.url)
      const host = url.host // "clip" or "thumb"
      const pathname = url.pathname // "/filename.mp4"

      console.log('Parsed URL:', { host, pathname })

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
      console.log('Processing file:', { type, encodedFilename, filePath })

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

  // Keep the Electron tray available for normal launches and Windows startup mode.
  if (!launchedFromBackendTray) {
    createTray()
  } else {
    console.log('[Main] Skipping Electron tray creation')
  }

  // Create the main window (skip in startup mode)
  if (isStartupMode) {
    console.log('[Main] Startup mode: Skipping UI window, running in background')
  } else {
    await createWindow().catch(err => {
      console.error('Failed to create window:', err)
    })
  }

  // If the backend tray launched us, give it a moment to exit before we start the background service.
  const backendStartDelayMs = launchedFromBackendTray ? 1500 : 0
  if (backendStartDelayMs > 0) {
    backendStatus = 'starting'
    updateTrayVisibility()
    console.log(`Delaying backend startup by ${backendStartDelayMs}ms for tray handoff`)
  }
  setTimeout(() => {
    requestBackendStartIfNeeded()
  }, backendStartDelayMs)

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
      const result = await cleanupOrphanedCache(getClipsPath(), thumbnailsPath)
      if (result.deletedCount > 0) {
        console.log(`[Main] Cleaned up ${result.deletedCount} orphaned cache files`)
      }
      if (result.errors.length > 0) {
        console.warn('[Main] Cleanup errors:', result.errors)
      }

      // Pre-generate thumbnails in background
      preGenerateThumbnails()

      // Clean up old .clipvault.json files from clips folder (move to clips-metadata)
      console.log('[Main] Migrating old metadata files to clips-metadata folder...')
      try {
        const clipsDir = getClipsPath()
        if (existsSync(clipsDir)) {
          const files = await readdir(clipsDir)
          const oldMetadataFiles = files.filter(f => f.endsWith('.clipvault.json'))

          for (const oldFile of oldMetadataFiles) {
            const oldPath = join(clipsDir, oldFile)
            const clipId = oldFile.replace('.clipvault.json', '')

            // Read old content
            try {
              const content = await readFile(oldPath, 'utf-8')
              const metadata = JSON.parse(content)

              // Check if new location already has data
              const newPath = join(clipsDir, 'clips-metadata', `${clipId}.json`)
              let existingData = null
              if (existsSync(newPath)) {
                existingData = JSON.parse(await readFile(newPath, 'utf-8'))
              }

              // Merge: old data takes precedence
              const mergedData = { ...existingData, ...metadata }

              // Write to new location
              const metadataDir = join(clipsDir, 'clips-metadata')
              if (!existsSync(metadataDir)) {
                await mkdir(metadataDir, { recursive: true })
              }
              await writeFile(newPath, JSON.stringify(mergedData, null, 2), 'utf-8')

              // Delete old file
              await fsUnlinkAsync(oldPath)
              console.log(`[Main] Migrated ${oldFile} -> clips-metadata/${clipId}.json`)
            } catch (e) {
              console.error(`[Main] Failed to migrate ${oldFile}:`, e)
            }
          }
          if (oldMetadataFiles.length > 0) {
            console.log(`[Main] Migrated ${oldMetadataFiles.length} metadata files`)
          }
        }
      } catch (e) {
        console.error('[Main] Failed to migrate old metadata files:', e)
      }
    } catch (error) {
      console.error('[Main] Failed to run startup cleanup:', error)
    }
  }, 5000) // Wait 5 seconds after startup to let backend initialize

  // Verify backend started after a short delay
  setTimeout(() => {
    try {
      const { backendLogPath } = getBackendPaths()
      const checkOutput = execSync('tasklist /NH /FO CSV /FI "IMAGENAME eq ClipVault.exe"', {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      const isRunning = checkOutput.includes('ClipVault.exe')
      console.log('Backend verification after spawn:', isRunning ? 'running' : 'not running')

      // Check if log file was created
      if (existsSync(backendLogPath)) {
        console.log('Backend log file exists:', backendLogPath)
      } else {
        console.warn('Backend log file not found - spawn may have failed silently')
      }
    } catch (e) {
      console.log('Could not verify backend status:', e)
    }
  }, 2000)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  // Don't quit on macOS when all windows are closed
  if (process.platform !== 'darwin') {
    // Only quit if there's no tray
    if (!tray) {
      app.quit()
    }
  }
})

// Handle app quit
app.on('before-quit', _event => {
  console.log('App is quitting...')
  isQuitting = true
  saveWindowStateImmediate()
  stopClipsWatcher()
  if (shouldDestroyTrayOnQuit) {
    destroyTray()
  }
})

// Set app as quitting when user chooses Exit from tray
app.on('will-quit', () => {
  isQuitting = true
})
