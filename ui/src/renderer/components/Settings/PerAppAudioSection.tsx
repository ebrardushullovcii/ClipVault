import { useState, useMemo, useEffect } from 'react'
import type { ComponentType } from 'react'
import {
  Gamepad2,
  Headphones,
  Music,
  Globe,
  Layers,
  Plus,
  X,
  RefreshCw,
  FolderSearch,
  ShieldCheck,
  Search,
  Ban,
  Sparkles,
  ChevronDown,
  RotateCcw,
  SlidersHorizontal,
  Volume2,
  Film,
  AppWindow,
  Radar,
  ArrowRight,
  Pencil,
  Terminal,
} from 'lucide-react'
import type {
  AppSettings,
  AudioAppsDiscoveryResult,
  CustomGameConfig,
  PerAppTrackConfig,
} from '../../types/electron'

interface PerAppAudioSectionProps {
  settings: AppSettings
  discovery: AudioAppsDiscoveryResult | null
  discoveryLoading: boolean
  onRefreshDiscovery: () => void
  onUpdateAudio: (key: keyof AppSettings['audio'], value: unknown) => void
  onUpdateGames: (nextGames: NonNullable<AppSettings['games']>) => void
}

type AppCategory = 'voice' | 'music' | 'browser' | 'media' | 'other'
type AppSource = 'running' | 'installed' | 'custom' | 'catalog'
type PickerFilter = 'all' | 'running' | 'assigned' | 'voice' | 'music' | 'browser' | 'media'
type IconType = ComponentType<{ className?: string }>

interface RoutableApp {
  executable: string
  displayName: string
  category: AppCategory
  source: AppSource
  isRunning: boolean
  hasAudioSession: boolean
  isGame: boolean
}

const DEFAULT_PER_APP_TRACKS: PerAppTrackConfig[] = [
  { id: 'game', name: 'Game', role: 'game', enabled: true, apps: [] },
  {
    id: 'voice',
    name: 'Voice Chat',
    role: 'custom',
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
    role: 'custom',
    enabled: true,
    apps: ['Spotify.exe', 'AppleMusic.exe', 'TIDAL.exe', 'iTunes.exe', 'foobar2000.exe'],
  },
  {
    id: 'browser',
    name: 'Browser',
    role: 'custom',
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

const PICKER_FILTERS: Array<{ id: PickerFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'running', label: 'Running' },
  { id: 'assigned', label: 'Routed' },
  { id: 'voice', label: 'Voice' },
  { id: 'music', label: 'Music' },
  { id: 'browser', label: 'Browser' },
  { id: 'media', label: 'Media & Tools' },
]

const SECTION_LABELS: Record<AppSource, string> = {
  running: 'Running now',
  installed: 'Installed on this PC',
  custom: 'Custom apps',
  catalog: 'Popular apps',
}

const SECTION_ORDER: AppSource[] = ['running', 'installed', 'custom', 'catalog']

const CATEGORY_META: Record<AppCategory, { label: string; Icon: IconType; tint: string }> = {
  voice: { label: 'Voice', Icon: Headphones, tint: 'text-violet-300' },
  music: { label: 'Music', Icon: Music, tint: 'text-rose-300' },
  browser: { label: 'Browser', Icon: Globe, tint: 'text-sky-300' },
  media: { label: 'Media', Icon: Film, tint: 'text-amber-300' },
  other: { label: 'App', Icon: AppWindow, tint: 'text-text-secondary' },
}

const CHIP_LIMIT = 6

// Shared control styles so every input/button in this section reads as one system.
const INPUT_CLASS =
  'h-8 w-full rounded-lg border border-border bg-background-primary/60 px-3 text-xs text-text-primary placeholder:text-text-muted transition-colors focus:border-accent-primary/70 focus:outline-none focus:ring-2 focus:ring-accent-primary/20'
const BUTTON_GHOST =
  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background-tertiary px-3 text-xs font-medium text-text-secondary transition-colors hover:border-text-muted/60 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:pointer-events-none disabled:opacity-50'
const BUTTON_PRIMARY =
  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent-primary px-3 text-xs font-semibold text-background-primary transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background-secondary disabled:pointer-events-none disabled:opacity-40'
const BUTTON_ICON =
  'grid h-8 w-8 shrink-0 place-items-center rounded-lg text-text-muted transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:pointer-events-none disabled:opacity-50'

const cleanExeDisplay = (exe: string, discovery: AudioAppsDiscoveryResult | null): string => {
  const lower = exe.toLowerCase()
  const running = discovery?.runningApps.find(a => a.executable.toLowerCase() === lower)
  if (running?.displayName) return running.displayName
  const installed = discovery?.installedApps.find(a => a.executable.toLowerCase() === lower)
  if (installed?.displayName) return installed.displayName
  const catalog = discovery?.catalogApps?.find(a => a.executable.toLowerCase() === lower)
  if (catalog?.displayName) return catalog.displayName
  return exe.replace(/\.exe$/i, '')
}

const extractFileName = (filePath: string): string => {
  const parts = filePath.split(/[/\\]/)
  return parts[parts.length - 1] || filePath
}

const isOpenDialogResult = (
  value: unknown
): value is { canceled: boolean; filePaths: string[] } => {
  if (!value || typeof value !== 'object') return false
  const record = value as { canceled?: unknown; filePaths?: unknown }
  return typeof record.canceled === 'boolean' && Array.isArray(record.filePaths)
}

const appMatchesFilter = (
  app: RoutableApp,
  filter: PickerFilter,
  assigned: Map<string, PerAppTrackConfig>
): boolean => {
  if (filter === 'all') return true
  if (filter === 'running') return app.isRunning
  if (filter === 'assigned') return assigned.has(app.executable.toLowerCase())
  return app.category === filter
}

const trackIconFor = (track: PerAppTrackConfig): IconType => {
  if (track.role === 'game') return Gamepad2
  if (track.id === 'voice') return Headphones
  if (track.id === 'music') return Music
  if (track.id === 'browser') return Globe
  return Layers
}

/* ------------------------------------------------------------------------- */
/* Small presentational primitives                                           */
/* ------------------------------------------------------------------------- */

const LiveDot: React.FC<{ active: boolean }> = ({ active }) => (
  <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
    {active && (
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
    )}
    <span
      className={`relative inline-flex h-2 w-2 rounded-full ${
        active ? 'bg-emerald-400' : 'bg-text-muted'
      }`}
    />
  </span>
)

const Toggle: React.FC<{
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  disabled?: boolean
}> = ({ checked, onChange, label, disabled }) => (
  <label
    className={`relative inline-flex shrink-0 items-center ${
      disabled ? 'cursor-not-allowed' : 'cursor-pointer'
    }`}
  >
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={e => onChange(e.target.checked)}
      aria-label={label}
      className="peer sr-only"
    />
    <span className="relative h-5 w-9 rounded-full bg-accent-disabled transition-colors after:absolute after:left-[3px] after:top-[3px] after:h-3.5 after:w-3.5 after:rounded-full after:bg-white after:shadow-sm after:transition-all peer-checked:bg-accent-primary peer-checked:after:left-[19px] peer-focus-visible:ring-2 peer-focus-visible:ring-accent-primary/50 peer-disabled:opacity-50" />
  </label>
)

const AppIcon: React.FC<{ app: RoutableApp }> = ({ app }) => {
  const meta = CATEGORY_META[app.category]
  const Icon = app.isGame ? Gamepad2 : meta.Icon
  const tint = app.isGame ? 'text-accent-primary' : meta.tint
  return (
    <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-background-elevated ring-1 ring-inset ring-white/[0.06]">
      <Icon className={`h-4 w-4 ${tint}`} />
      {app.isRunning && (
        <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-background-secondary p-[2px]">
          <LiveDot active={app.hasAudioSession} />
        </span>
      )}
    </span>
  )
}

const SectionLabel: React.FC<{ children: React.ReactNode; hint?: React.ReactNode }> = ({
  children,
  hint,
}) => (
  <div className="mb-2 flex items-baseline justify-between gap-3">
    <span className="text-sm font-medium text-text-secondary">{children}</span>
    {hint && <span className="text-xs text-text-muted">{hint}</span>}
  </div>
)

/* ------------------------------------------------------------------------- */
/* Main section                                                              */
/* ------------------------------------------------------------------------- */

export const PerAppAudioSection: React.FC<PerAppAudioSectionProps> = ({
  settings,
  discovery,
  discoveryLoading,
  onRefreshDiscovery,
  onUpdateAudio,
  onUpdateGames,
}) => {
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerTargetId, setPickerTargetId] = useState<string>('voice')
  const [pickerSearch, setPickerSearch] = useState('')
  const [pickerFilter, setPickerFilter] = useState<PickerFilter>('all')
  const [manualExeInput, setManualExeInput] = useState('')
  const [expandedTracks, setExpandedTracks] = useState<Set<string>>(() => new Set())

  const [showDetectedGames, setShowDetectedGames] = useState(false)
  const [showGameOverrides, setShowGameOverrides] = useState(false)
  const [customGameName, setCustomGameName] = useState('')
  const [customGameExe, setCustomGameExe] = useState('')
  const [ignoreExeInput, setIgnoreExeInput] = useState('')

  const captureMode = settings.audio.capture_mode === 'per_app' ? 'per_app' : 'classic'
  const tracks = useMemo(() => settings.audio.per_app_tracks ?? [], [settings.audio.per_app_tracks])
  const customGames: CustomGameConfig[] = settings.games?.custom_games ?? []
  const ignoredExecutables: string[] = settings.games?.ignored_executables ?? []
  const loopbackSupported = discovery ? discovery.loopbackSupported : true

  const runningByExe = useMemo(() => {
    const map = new Map<string, { hasAudioSession: boolean; displayName: string }>()
    for (const app of discovery?.runningApps ?? []) {
      map.set(app.executable.toLowerCase(), {
        hasAudioSession: app.hasAudioSession,
        displayName: app.displayName,
      })
    }
    return map
  }, [discovery])

  const assignedTrackByExe = useMemo(() => {
    const map = new Map<string, PerAppTrackConfig>()
    for (const track of tracks) {
      for (const exe of track.apps) {
        map.set(exe.toLowerCase(), track)
      }
    }
    return map
  }, [tracks])

  const trackNumberById = useMemo(() => {
    const map = new Map<string, number>()
    tracks.forEach((t, i) => map.set(t.id, i + 3))
    return map
  }, [tracks])

  const runningGame = useMemo(() => discovery?.runningApps.find(a => a.isGame) ?? null, [discovery])

  const updateTrack = (
    trackId: string,
    updater: (track: PerAppTrackConfig) => PerAppTrackConfig
  ) => {
    const next = tracks.map(t => (t.id === trackId ? updater(t) : t))
    onUpdateAudio('per_app_tracks', next)
  }

  const assignAppToTrack = (trackId: string, executable: string) => {
    const cleaned = extractFileName(executable.trim())
    if (!cleaned) return
    const exeName = cleaned.toLowerCase().endsWith('.exe') ? cleaned : `${cleaned}.exe`
    const exeLower = exeName.toLowerCase()

    // Ensure an executable lives on at most one per-app track at a time (prevents overlap).
    const next = tracks.map(t => {
      const filtered = t.apps.filter(a => a.toLowerCase() !== exeLower)
      if (trackId && t.id === trackId) {
        return { ...t, apps: [...filtered, exeName] }
      }
      return { ...t, apps: filtered }
    })
    onUpdateAudio('per_app_tracks', next)
  }

  const removeAppFromTrack = (trackId: string, executable: string) => {
    const exeLower = executable.toLowerCase()
    updateTrack(trackId, t => ({
      ...t,
      apps: t.apps.filter(a => a.toLowerCase() !== exeLower),
    }))
  }

  const handleResetDefaultTracks = () => {
    onUpdateAudio(
      'per_app_tracks',
      DEFAULT_PER_APP_TRACKS.map(t => ({ ...t, apps: [...t.apps] }))
    )
  }

  const handleBrowseExecutableForTrack = async (trackId: string) => {
    try {
      const result: unknown = await window.electronAPI.dialog.openExecutable()
      if (isOpenDialogResult(result) && !result.canceled && result.filePaths.length > 0) {
        assignAppToTrack(trackId, result.filePaths[0])
      }
    } catch (error) {
      console.error('Failed to browse executable:', error)
    }
  }

  const handleBrowseCustomGame = async () => {
    try {
      const result: unknown = await window.electronAPI.dialog.openExecutable()
      if (isOpenDialogResult(result) && !result.canceled && result.filePaths.length > 0) {
        const exe = extractFileName(result.filePaths[0])
        setCustomGameExe(exe)
        if (!customGameName.trim()) {
          setCustomGameName(exe.replace(/\.exe$/i, ''))
        }
      }
    } catch (error) {
      console.error('Failed to browse game executable:', error)
    }
  }

  const handleAddCustomGame = () => {
    const rawExe = extractFileName(customGameExe.trim())
    if (!rawExe) return
    const exe = rawExe.toLowerCase().endsWith('.exe') ? rawExe : `${rawExe}.exe`
    const name = customGameName.trim() || exe.replace(/\.exe$/i, '')
    const filtered = customGames.filter(g => g.executable.toLowerCase() !== exe.toLowerCase())
    const nextIgnored = ignoredExecutables.filter(e => e.toLowerCase() !== exe.toLowerCase())
    onUpdateGames({
      custom_games: [...filtered, { name, executable: exe }],
      ignored_executables: nextIgnored,
    })
    setCustomGameName('')
    setCustomGameExe('')
  }

  const handleRemoveCustomGame = (exe: string) => {
    onUpdateGames({
      custom_games: customGames.filter(g => g.executable.toLowerCase() !== exe.toLowerCase()),
      ignored_executables: ignoredExecutables,
    })
  }

  const handleAddIgnoredExe = (exeInput: string) => {
    const rawExe = extractFileName(exeInput.trim())
    if (!rawExe) return
    const exe = rawExe.toLowerCase().endsWith('.exe') ? rawExe : `${rawExe}.exe`
    if (ignoredExecutables.some(e => e.toLowerCase() === exe.toLowerCase())) return
    onUpdateGames({
      custom_games: customGames.filter(g => g.executable.toLowerCase() !== exe.toLowerCase()),
      ignored_executables: [...ignoredExecutables, exe],
    })
    setIgnoreExeInput('')
  }

  const handleRemoveIgnoredExe = (exe: string) => {
    onUpdateGames({
      custom_games: customGames,
      ignored_executables: ignoredExecutables.filter(e => e.toLowerCase() !== exe.toLowerCase()),
    })
  }

  /* ----------------------------- App picker ----------------------------- */

  const openPicker = (focusTrack?: PerAppTrackConfig) => {
    const fallback =
      tracks.find(t => t.enabled && t.role !== 'game') ?? tracks.find(t => t.enabled) ?? tracks[0]
    const target = focusTrack ?? fallback
    if (target) setPickerTargetId(target.id)
    setPickerSearch('')
    setPickerFilter(
      focusTrack &&
        (focusTrack.id === 'voice' || focusTrack.id === 'music' || focusTrack.id === 'browser')
        ? focusTrack.id
        : 'all'
    )
    setManualExeInput('')
    setPickerOpen(true)
    if (!discovery && !discoveryLoading) onRefreshDiscovery()
  }

  useEffect(() => {
    if (!pickerOpen) return
    const onKeyDown = (e: { key: string }) => {
      if (e.key === 'Escape') setPickerOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pickerOpen])

  const pickerTarget = tracks.find(t => t.id === pickerTargetId) ?? null

  // Every app the user could route: running now, installed, the premade catalog, and any
  // custom executables already assigned to a track. Running wins over installed wins over catalog.
  const allApps = useMemo(() => {
    const merged = new Map<string, RoutableApp>()
    for (const app of discovery?.runningApps ?? []) {
      merged.set(app.executable.toLowerCase(), {
        executable: app.executable,
        displayName: app.isGame && app.gameName ? app.gameName : app.displayName,
        category: app.category,
        source: 'running',
        isRunning: true,
        hasAudioSession: app.hasAudioSession,
        isGame: app.isGame,
      })
    }
    const addStatic = (
      list: Array<{ executable: string; displayName: string; category: AppCategory }>,
      source: AppSource
    ) => {
      for (const app of list) {
        const key = app.executable.toLowerCase()
        if (merged.has(key)) continue
        merged.set(key, {
          executable: app.executable,
          displayName: app.displayName,
          category: app.category,
          source,
          isRunning: false,
          hasAudioSession: false,
          isGame: false,
        })
      }
    }
    addStatic(discovery?.installedApps ?? [], 'installed')
    addStatic(discovery?.catalogApps ?? [], 'catalog')
    for (const track of tracks) {
      for (const exe of track.apps) {
        const key = exe.toLowerCase()
        if (merged.has(key)) continue
        merged.set(key, {
          executable: exe,
          displayName: exe.replace(/\.exe$/i, ''),
          category: 'other',
          source: 'custom',
          isRunning: false,
          hasAudioSession: false,
          isGame: false,
        })
      }
    }
    return Array.from(merged.values())
  }, [discovery, tracks])

  const searchedApps = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase()
    if (!q) return allApps
    return allApps.filter(
      a =>
        a.displayName.toLowerCase().includes(q) ||
        a.executable.toLowerCase().includes(q) ||
        a.category.includes(q)
    )
  }, [allApps, pickerSearch])

  const filterCounts = useMemo(() => {
    const counts = {} as Record<PickerFilter, number>
    for (const f of PICKER_FILTERS) counts[f.id] = 0
    for (const app of searchedApps) {
      for (const f of PICKER_FILTERS) {
        if (appMatchesFilter(app, f.id, assignedTrackByExe)) counts[f.id] += 1
      }
    }
    return counts
  }, [searchedApps, assignedTrackByExe])

  const pickerSections = useMemo(() => {
    const visible = searchedApps.filter(a => appMatchesFilter(a, pickerFilter, assignedTrackByExe))
    return SECTION_ORDER.map(source => {
      const apps = visible
        .filter(a => a.source === source)
        .sort((a, b) => {
          if (source === 'running' && a.hasAudioSession !== b.hasAudioSession) {
            return a.hasAudioSession ? -1 : 1
          }
          return a.displayName.localeCompare(b.displayName)
        })
      return { source, apps }
    }).filter(s => s.apps.length > 0)
  }, [searchedApps, pickerFilter, assignedTrackByExe])

  const pickerResultCount = pickerSections.reduce((n, s) => n + s.apps.length, 0)

  const addManualExe = (raw: string) => {
    if (!raw.trim() || !pickerTarget) return
    assignAppToTrack(pickerTarget.id, raw)
    setManualExeInput('')
  }

  const toggleAppOnTarget = (app: RoutableApp) => {
    if (!pickerTarget || !pickerTarget.enabled) return
    const assigned = assignedTrackByExe.get(app.executable.toLowerCase())
    if (assigned?.id === pickerTarget.id) {
      removeAppFromTrack(pickerTarget.id, app.executable)
    } else {
      assignAppToTrack(pickerTarget.id, app.executable)
    }
  }

  /* --------------------------- Discovery summary -------------------------- */

  const runningCount = discovery?.runningApps.length ?? 0
  const installedCount = discovery?.installedApps.length ?? 0
  const catalogCount = discovery?.catalogApps?.length ?? 0

  // Apps playing audio right now that aren't routed yet, matched to an obvious track.
  const routeSuggestions = useMemo(() => {
    const out: Array<{ executable: string; displayName: string; track: PerAppTrackConfig }> = []
    for (const app of discovery?.runningApps ?? []) {
      if (!app.hasAudioSession || app.isGame) continue
      if (assignedTrackByExe.has(app.executable.toLowerCase())) continue
      const track = tracks.find(t => t.id === app.category && t.enabled)
      if (!track) continue
      out.push({ executable: app.executable, displayName: app.displayName, track })
      if (out.length >= 4) break
    }
    return out
  }, [discovery, tracks, assignedTrackByExe])

  const toggleExpanded = (trackId: string) => {
    setExpandedTracks(prev => {
      const next = new Set(prev)
      if (next.has(trackId)) next.delete(trackId)
      else next.add(trackId)
      return next
    })
  }

  /* ------------------------------------------------------------------------ */

  const modeCard = (opts: {
    id: 'classic' | 'per_app'
    title: string
    description: string
    Icon: IconType
    badge?: string
    disabled?: boolean
  }) => {
    const selected = captureMode === opts.id
    return (
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={opts.disabled}
        onClick={() => onUpdateAudio('capture_mode', opts.id)}
        className={`group relative flex gap-3.5 rounded-lg border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:cursor-not-allowed disabled:opacity-50 ${
          selected
            ? 'border-accent-primary/70 bg-accent-primary/[0.07]'
            : 'border-border bg-background-tertiary hover:border-text-muted/50'
        }`}
      >
        <span
          className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ring-1 ring-inset transition-colors ${
            selected
              ? 'bg-accent-primary/15 text-accent-primary ring-accent-primary/25'
              : 'bg-background-elevated text-text-muted ring-white/[0.06] group-hover:text-text-secondary'
          }`}
        >
          <opts.Icon className="h-[18px] w-[18px]" />
        </span>
        <span className="min-w-0 flex-1 pr-6">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-text-primary">{opts.title}</span>
            {opts.badge && (
              <span className="rounded bg-accent-primary/15 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-accent-primary">
                {opts.badge}
              </span>
            )}
          </span>
          <span className="mt-1 block text-xs leading-relaxed text-text-muted">
            {opts.description}
          </span>
        </span>
        <span
          aria-hidden="true"
          className={`absolute right-4 top-4 grid h-4 w-4 place-items-center rounded-full ring-1 ring-inset transition-colors ${
            selected ? 'bg-accent-primary ring-accent-primary' : 'ring-border'
          }`}
        >
          {selected && <span className="h-1.5 w-1.5 rounded-full bg-background-primary" />}
        </span>
      </button>
    )
  }

  return (
    <div className="space-y-6">
      {/* Audio Track Mode */}
      <div>
        <SectionLabel>Audio Track Mode</SectionLabel>
        <div
          role="radiogroup"
          aria-label="Audio track mode"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2"
        >
          {modeCard({
            id: 'classic',
            title: 'Classic (System + Mic)',
            description: '2 tracks: full desktop audio and microphone. Lowest overhead.',
            Icon: Volume2,
          })}
          {modeCard({
            id: 'per_app',
            title: 'Per-App Tracks + System Backup',
            description:
              'Separate Game, Voice Chat, Music, Browser, and Mic in the editor, with System Audio kept muted as a safety backup.',
            Icon: SlidersHorizontal,
            badge: 'Up to 6 tracks',
            disabled: !loopbackSupported,
          })}
        </div>
        {!loopbackSupported && (
          <p className="mt-2 text-xs text-amber-400">
            Per-App Audio requires Windows 10 version 2004 (build 19041) or newer.
          </p>
        )}
      </div>

      {/* Per-App Tracks */}
      {captureMode === 'per_app' && (
        <div>
          <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
            <div>
              <div className="text-sm font-medium text-text-secondary">Per-App Tracks</div>
              <p className="mt-0.5 text-xs text-text-muted">
                Tracks 3–6 in the editor. Silent tracks hide automatically.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleResetDefaultTracks}
                className={`${BUTTON_GHOST} border-transparent bg-transparent text-text-muted`}
                title="Restore the default track names and app presets"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset defaults
              </button>
              <button
                type="button"
                onClick={onRefreshDiscovery}
                disabled={discoveryLoading}
                className={BUTTON_GHOST}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${discoveryLoading ? 'animate-spin' : ''}`} />
                {discoveryLoading ? 'Scanning…' : 'Scan PC'}
              </button>
            </div>
          </div>

          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background-tertiary">
            {tracks.length === 0 && (
              <div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
                <p className="text-sm text-text-muted">No per-app tracks are configured.</p>
                <button type="button" onClick={handleResetDefaultTracks} className={BUTTON_GHOST}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restore default tracks
                </button>
              </div>
            )}

            {tracks.map(track => {
              const trackNumber = trackNumberById.get(track.id) ?? 0
              const isGameTrack = track.role === 'game'
              const TrackIcon = trackIconFor(track)
              const expanded = expandedTracks.has(track.id)
              const visibleApps = expanded ? track.apps : track.apps.slice(0, CHIP_LIMIT)
              const hiddenCount = track.apps.length - visibleApps.length
              const liveCount = track.apps.filter(
                a => runningByExe.get(a.toLowerCase())?.hasAudioSession
              ).length

              return (
                <div key={track.id} className="flex gap-3.5 px-4 py-3.5">
                  <span
                    className={`mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg ring-1 ring-inset transition-colors ${
                      track.enabled
                        ? 'bg-accent-primary/10 text-accent-primary ring-accent-primary/20'
                        : 'bg-background-elevated text-text-muted ring-white/[0.06]'
                    }`}
                  >
                    <TrackIcon className="h-[18px] w-[18px]" />
                  </span>

                  <div
                    className={`min-w-0 flex-1 transition-opacity ${
                      track.enabled ? '' : 'opacity-50'
                    }`}
                  >
                    <div className="flex min-h-[28px] flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono text-[10px] font-medium tracking-wider text-text-muted">
                        T{trackNumber}
                      </span>
                      {isGameTrack ? (
                        <span className="text-sm font-medium text-text-primary">{track.name}</span>
                      ) : (
                        <span className="group/name relative -mx-1.5 inline-grid max-w-[240px] items-center">
                          <span
                            aria-hidden="true"
                            className="invisible col-start-1 row-start-1 whitespace-pre border border-transparent px-1.5 pr-6 text-sm font-medium"
                          >
                            {track.name || 'Track'}
                          </span>
                          <input
                            type="text"
                            value={track.name}
                            maxLength={32}
                            onChange={e =>
                              updateTrack(track.id, t => ({ ...t, name: e.target.value }))
                            }
                            aria-label={`Track ${trackNumber} name`}
                            className="col-start-1 row-start-1 h-7 w-full min-w-[4rem] rounded-md border border-transparent bg-transparent px-1.5 pr-6 text-sm font-medium text-text-primary transition-colors hover:bg-white/[0.04] focus:border-accent-primary/60 focus:bg-background-primary focus:outline-none"
                          />
                          <Pencil
                            aria-hidden="true"
                            className="pointer-events-none absolute right-1.5 h-3 w-3 text-text-muted opacity-0 transition-opacity group-hover/name:opacity-100"
                          />
                        </span>
                      )}
                      {isGameTrack && (
                        <span className="rounded-full bg-accent-primary/10 px-2 py-0.5 text-[10px] font-medium text-accent-primary ring-1 ring-inset ring-accent-primary/20">
                          Auto-follows active game
                        </span>
                      )}
                      {!isGameTrack && liveCount > 0 && (
                        <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400">
                          <LiveDot active />
                          {liveCount} playing
                        </span>
                      )}
                    </div>

                    {isGameTrack && (
                      <p className="mt-1 text-xs leading-relaxed text-text-muted">
                        Locks onto your running game (Steam, Epic, Riot, GOG, Xbox, Unity, Unreal
                        &amp; GameConfigStore) and stays locked when you Alt-Tab to Discord.
                        {runningGame && (
                          <span className="ml-1.5 inline-flex items-center gap-1.5 align-middle text-emerald-400">
                            <LiveDot active={runningGame.hasAudioSession} />
                            {runningGame.gameName || runningGame.displayName}
                          </span>
                        )}
                      </p>
                    )}

                    {track.apps.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {visibleApps.map(appExe => {
                          const live = runningByExe.get(appExe.toLowerCase())
                          return (
                            <span
                              key={appExe}
                              title={
                                live
                                  ? `${appExe} · ${live.hasAudioSession ? 'Playing audio' : 'Running'}`
                                  : appExe
                              }
                              className={`group/chip inline-flex h-6 items-center gap-1.5 rounded-md pl-2 pr-0.5 text-xs ring-1 ring-inset transition-colors ${
                                live
                                  ? 'bg-emerald-500/[0.08] text-text-primary ring-emerald-500/25'
                                  : 'bg-background-primary/50 text-text-secondary ring-border'
                              }`}
                            >
                              {live && <LiveDot active={live.hasAudioSession} />}
                              <span className="max-w-[160px] truncate">
                                {cleanExeDisplay(appExe, discovery)}
                              </span>
                              <button
                                type="button"
                                onClick={() => removeAppFromTrack(track.id, appExe)}
                                aria-label={`Remove ${appExe} from ${track.name}`}
                                className="grid h-5 w-5 place-items-center rounded text-text-muted opacity-60 transition-all hover:bg-white/10 hover:text-text-primary hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-primary group-hover/chip:opacity-100"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          )
                        })}
                        {(hiddenCount > 0 || expanded) && track.apps.length > CHIP_LIMIT && (
                          <button
                            type="button"
                            onClick={() => toggleExpanded(track.id)}
                            className="inline-flex h-6 items-center rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-white/[0.05] hover:text-text-primary"
                          >
                            {expanded ? 'Show less' : `+${hiddenCount} more`}
                          </button>
                        )}
                      </div>
                    )}

                    {!isGameTrack && track.apps.length === 0 && (
                      <p className="mt-1 text-xs text-text-muted">
                        No apps yet.{' '}
                        <button
                          type="button"
                          onClick={() => openPicker(track)}
                          disabled={!track.enabled}
                          className="font-medium text-accent-primary hover:underline disabled:pointer-events-none"
                        >
                          Choose apps
                        </button>
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-start gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => openPicker(track)}
                      disabled={!track.enabled}
                      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:pointer-events-none disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add
                    </button>
                    <span className="pt-1">
                      <Toggle
                        checked={track.enabled}
                        onChange={checked =>
                          updateTrack(track.id, t => ({ ...t, enabled: checked }))
                        }
                        label={`${track.enabled ? 'Disable' : 'Enable'} ${track.name} track`}
                      />
                    </span>
                  </div>
                </div>
              )
            })}

            {/* Discovery footer: what was found + quick routing */}
            {tracks.length > 0 && (
              <div className="space-y-3 bg-background-primary/30 px-4 py-3">
                {routeSuggestions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 text-xs text-text-muted">Playing audio, not routed:</span>
                    {routeSuggestions.map(s => (
                      <button
                        key={s.executable}
                        type="button"
                        onClick={() => assignAppToTrack(s.track.id, s.executable)}
                        title={`Route ${s.displayName} to ${s.track.name}`}
                        className="group inline-flex h-6 items-center gap-1.5 rounded-md bg-background-tertiary px-2 text-xs text-text-secondary ring-1 ring-inset ring-border transition-colors hover:text-text-primary hover:ring-accent-primary/50"
                      >
                        <LiveDot active />
                        {s.displayName}
                        <ArrowRight className="h-3 w-3 text-text-muted transition-colors group-hover:text-accent-primary" />
                        <span className="text-text-muted group-hover:text-accent-primary">
                          {s.track.name}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5 text-xs text-text-muted">
                    <Radar
                      className={`h-4 w-4 shrink-0 ${
                        discoveryLoading ? 'animate-pulse text-accent-primary' : 'text-text-muted'
                      }`}
                    />
                    {discoveryLoading && !discovery ? (
                      <span>Scanning this PC for apps…</span>
                    ) : discovery ? (
                      <span>
                        <span className="font-medium text-text-secondary">{runningCount}</span>{' '}
                        running ·{' '}
                        <span className="font-medium text-text-secondary">{installedCount}</span>{' '}
                        installed ·{' '}
                        <span className="font-medium text-text-secondary">{catalogCount}</span>{' '}
                        popular apps
                      </span>
                    ) : (
                      <span>Scan your PC to see which apps you can route.</span>
                    )}
                  </div>
                  <button type="button" onClick={() => openPicker()} className={BUTTON_GHOST}>
                    Browse &amp; route apps
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>

          <p className="mt-2.5 flex items-start gap-2 text-xs leading-relaxed text-text-muted">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-primary/80" />
            <span>
              Apps without a track are still captured in the muted System Audio backup on Track 1.
              Apps on Voice Chat, Music, or Browser are never treated as games, and ClipVault&apos;s
              own save sound is excluded.
            </span>
          </p>
        </div>
      )}

      {/* Smart Game Detection & Overrides */}
      <div className="overflow-hidden rounded-xl border border-border bg-background-tertiary">
        <button
          type="button"
          onClick={() => {
            if (!showGameOverrides && !discovery && !discoveryLoading) onRefreshDiscovery()
            setShowGameOverrides(v => !v)
          }}
          aria-expanded={showGameOverrides}
          className="flex w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors hover:bg-white/[0.02] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-primary/50"
        >
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-primary/10 text-accent-primary ring-1 ring-inset ring-accent-primary/20">
            <Sparkles className="h-[18px] w-[18px]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-text-primary">
              Smart Game Detection &amp; Overrides
            </span>
            <span className="mt-0.5 block text-xs text-text-muted">
              {discovery
                ? `${discovery.installedGames.length} installed game${discovery.installedGames.length === 1 ? '' : 's'} detected · ${customGames.length} custom · ${ignoredExecutables.length} ignored`
                : discoveryLoading
                  ? 'Scanning…'
                  : 'Detects Steam, Epic, Riot, GOG, Battle.net, Xbox & standalone games locally'}
            </span>
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-text-muted">
            {showGameOverrides ? 'Hide' : 'Manage'}
            <ChevronDown
              className={`h-4 w-4 transition-transform duration-200 ${
                showGameOverrides ? 'rotate-180' : ''
              }`}
            />
          </span>
        </button>

        {showGameOverrides && (
          <div className="divide-y divide-border border-t border-border">
            {/* Detected installed games */}
            {discovery && discovery.installedGames.length > 0 && (
              <div className="px-4 py-4">
                <SectionLabel
                  hint={
                    discovery.installedGames.length > 12 ? (
                      <button
                        type="button"
                        onClick={() => setShowDetectedGames(v => !v)}
                        className="font-medium text-accent-primary hover:underline"
                      >
                        {showDetectedGames
                          ? 'Show fewer'
                          : `Show all ${discovery.installedGames.length}`}
                      </button>
                    ) : undefined
                  }
                >
                  Auto-detected games
                </SectionLabel>
                <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                  {(showDetectedGames
                    ? discovery.installedGames
                    : discovery.installedGames.slice(0, 12)
                  ).map(g => (
                    <span
                      key={`${g.source}:${g.name}`}
                      className="inline-flex h-6 items-center gap-1.5 rounded-md bg-background-primary/50 px-2 text-xs text-text-secondary ring-1 ring-inset ring-border"
                    >
                      <span className="max-w-[180px] truncate">{g.name}</span>
                      <span className="text-[10px] font-medium uppercase tracking-wide text-text-muted">
                        {g.source}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Add as Game */}
            <div className="px-4 py-4">
              <SectionLabel hint="Always tag and capture these as games">Add as Game</SectionLabel>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  placeholder="Game title (e.g. My Indie Game)"
                  value={customGameName}
                  onChange={e => setCustomGameName(e.target.value)}
                  className={`${INPUT_CLASS} min-w-[140px] flex-1`}
                />
                <input
                  type="text"
                  placeholder="Executable (e.g. game.exe)"
                  value={customGameExe}
                  onChange={e => setCustomGameExe(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAddCustomGame()
                    }
                  }}
                  className={`${INPUT_CLASS} min-w-[140px] flex-1`}
                />
                <button
                  type="button"
                  onClick={() => void handleBrowseCustomGame()}
                  className={BUTTON_GHOST}
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                  Browse…
                </button>
                <button
                  type="button"
                  onClick={handleAddCustomGame}
                  disabled={!customGameExe.trim()}
                  className={BUTTON_PRIMARY}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
              </div>
              {customGames.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {customGames.map(g => (
                    <span
                      key={g.executable}
                      title={g.executable}
                      className="group/chip inline-flex h-6 items-center gap-1.5 rounded-md bg-accent-primary/[0.08] pl-2 pr-0.5 text-xs text-text-primary ring-1 ring-inset ring-accent-primary/25"
                    >
                      <Gamepad2 className="h-3 w-3 text-accent-primary" />
                      <span className="max-w-[160px] truncate">{g.name}</span>
                      <span className="text-[10px] text-text-muted">{g.executable}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveCustomGame(g.executable)}
                        aria-label={`Remove custom game ${g.name}`}
                        className="grid h-5 w-5 place-items-center rounded text-text-muted opacity-60 transition-all hover:bg-white/10 hover:text-text-primary hover:opacity-100 focus-visible:opacity-100 group-hover/chip:opacity-100"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Not a Game */}
            <div className="px-4 py-4">
              <SectionLabel hint="Ignore false positives like overlays or launchers">
                Not a Game
              </SectionLabel>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  placeholder="Executable to ignore (e.g. SomeOverlay.exe)"
                  value={ignoreExeInput}
                  onChange={e => setIgnoreExeInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAddIgnoredExe(ignoreExeInput)
                    }
                  }}
                  className={`${INPUT_CLASS} flex-1`}
                />
                <button
                  type="button"
                  onClick={() => handleAddIgnoredExe(ignoreExeInput)}
                  disabled={!ignoreExeInput.trim()}
                  className={BUTTON_GHOST}
                >
                  <Ban className="h-3.5 w-3.5" />
                  Ignore
                </button>
              </div>
              {ignoredExecutables.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {ignoredExecutables.map(exe => (
                    <span
                      key={exe}
                      className="group/chip inline-flex h-6 items-center gap-1.5 rounded-md bg-background-primary/50 pl-2 pr-0.5 text-xs text-text-secondary ring-1 ring-inset ring-border"
                    >
                      <Ban className="h-3 w-3 text-text-muted" />
                      <span className="max-w-[180px] truncate">{exe}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveIgnoredExe(exe)}
                        aria-label={`Stop ignoring ${exe}`}
                        className="grid h-5 w-5 place-items-center rounded text-text-muted opacity-60 transition-all hover:bg-white/10 hover:text-text-primary hover:opacity-100 focus-visible:opacity-100 group-hover/chip:opacity-100"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* App Routing Modal */}
      {pickerOpen && (
        <div
          className="fixed inset-0 z-50 !mt-0 flex animate-fade-in items-center justify-center bg-black/70 p-4"
          onClick={() => setPickerOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="app-routing-title"
            className="flex h-[min(720px,88vh)] w-full max-w-2xl animate-scale-in flex-col overflow-hidden rounded-2xl border border-border bg-background-secondary shadow-2xl shadow-black/60"
            onClick={e => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-start gap-3.5 px-5 pb-4 pt-5">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-primary/10 text-accent-primary ring-1 ring-inset ring-accent-primary/20">
                <SlidersHorizontal className="h-[18px] w-[18px]" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 id="app-routing-title" className="text-base font-semibold text-text-primary">
                  App Routing
                </h3>
                <p className="mt-0.5 text-xs text-text-muted">
                  Choose the track each app records to. Unrouted apps stay in the System Audio
                  backup.
                </p>
              </div>
              <button
                type="button"
                onClick={onRefreshDiscovery}
                disabled={discoveryLoading}
                className={BUTTON_ICON}
                title="Rescan this PC"
                aria-label="Rescan this PC"
              >
                <RefreshCw className={`h-4 w-4 ${discoveryLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                className={BUTTON_ICON}
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Toolbar */}
            <div className="space-y-3 border-b border-border px-5 pb-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
                <input
                  type="text"
                  value={pickerSearch}
                  onChange={e => setPickerSearch(e.target.value)}
                  placeholder={`Search ${allApps.length} apps…`}
                  autoFocus
                  className="h-10 w-full rounded-lg border border-border bg-background-primary/60 pl-9 pr-9 text-sm text-text-primary transition-colors placeholder:text-text-muted focus:border-accent-primary/70 focus:outline-none focus:ring-2 focus:ring-accent-primary/20"
                />
                {pickerSearch && (
                  <button
                    type="button"
                    onClick={() => setPickerSearch('')}
                    aria-label="Clear search"
                    className="absolute right-2 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-text-muted hover:bg-white/[0.06] hover:text-text-primary"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">
                {PICKER_FILTERS.map(f => {
                  const active = pickerFilter === f.id
                  const count = filterCounts[f.id] ?? 0
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setPickerFilter(f.id)}
                      aria-pressed={active}
                      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 ${
                        active
                          ? 'bg-text-primary text-background-primary'
                          : 'text-text-muted hover:bg-white/[0.06] hover:text-text-primary'
                      } ${!active && count === 0 ? 'opacity-50' : ''}`}
                    >
                      {f.id === 'running' && count > 0 && <LiveDot active={!active} />}
                      {f.label}
                      <span
                        className={`tabular-nums ${active ? 'text-background-primary/60' : 'text-text-muted/70'}`}
                      >
                        {count}
                      </span>
                    </button>
                  )
                })}
              </div>

              {tracks.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span className="mr-1 text-xs text-text-muted">Click an app to add it to</span>
                  {tracks.map(t => {
                    const Icon = trackIconFor(t)
                    const active = pickerTargetId === t.id
                    return (
                      <button
                        key={t.id}
                        type="button"
                        disabled={!t.enabled}
                        onClick={() => setPickerTargetId(t.id)}
                        aria-pressed={active}
                        title={t.enabled ? undefined : `${t.name} is disabled`}
                        className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium ring-1 ring-inset transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:cursor-not-allowed disabled:opacity-40 ${
                          active
                            ? 'bg-accent-primary/15 text-accent-primary ring-accent-primary/40'
                            : 'text-text-secondary ring-border hover:text-text-primary hover:ring-text-muted/50'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {t.name || `Track ${trackNumberById.get(t.id)}`}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {/* List */}
            <div className="flex-1 overflow-y-auto px-3 pb-3">
              {discoveryLoading && !discovery ? (
                <div className="space-y-1 pt-3">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-3 px-2.5 py-2">
                      <span className="h-8 w-8 animate-pulse rounded-lg bg-background-tertiary" />
                      <div className="flex-1 space-y-1.5">
                        <div className="h-3 w-32 animate-pulse rounded bg-background-tertiary" />
                        <div className="h-2.5 w-20 animate-pulse rounded bg-background-tertiary/70" />
                      </div>
                      <span className="h-7 w-28 animate-pulse rounded-lg bg-background-tertiary" />
                    </div>
                  ))}
                </div>
              ) : pickerResultCount === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-10 text-center">
                  <span className="grid h-10 w-10 place-items-center rounded-xl bg-background-tertiary text-text-muted">
                    <Search className="h-5 w-5" />
                  </span>
                  <div>
                    <div className="text-sm font-medium text-text-secondary">
                      {pickerSearch.trim()
                        ? `No apps match “${pickerSearch.trim()}”`
                        : 'Nothing here yet'}
                    </div>
                    <div className="mt-1 text-xs text-text-muted">
                      {discovery
                        ? 'Try another filter, or add the app’s .exe directly below.'
                        : 'Scan your PC to find running and installed apps.'}
                    </div>
                  </div>
                  {pickerSearch.trim() && pickerTarget?.enabled ? (
                    <button
                      type="button"
                      onClick={() => {
                        addManualExe(pickerSearch)
                        setPickerSearch('')
                      }}
                      className={BUTTON_GHOST}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add {`${extractFileName(pickerSearch.trim()).replace(/\.exe$/i, '')}.exe`} to{' '}
                      {pickerTarget.name}
                    </button>
                  ) : !discovery ? (
                    <button type="button" onClick={onRefreshDiscovery} className={BUTTON_GHOST}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      Scan PC
                    </button>
                  ) : null}
                </div>
              ) : (
                pickerSections.map(section => (
                  <div key={section.source}>
                    <div className="sticky top-0 z-10 flex items-center justify-between bg-background-secondary px-2.5 pb-1.5 pt-4">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                        {SECTION_LABELS[section.source]}
                      </span>
                      <span className="text-[11px] tabular-nums text-text-muted/70">
                        {section.apps.length}
                      </span>
                    </div>
                    <div className="space-y-px">
                      {section.apps.map(app => {
                        const assigned = assignedTrackByExe.get(app.executable.toLowerCase())
                        const onTarget = !!pickerTarget && assigned?.id === pickerTarget.id
                        const status = app.hasAudioSession
                          ? 'Playing audio'
                          : app.isRunning
                            ? 'Running'
                            : null
                        return (
                          <div
                            key={app.executable}
                            className={`group/row flex items-center gap-3 rounded-lg px-2.5 py-1.5 transition-colors ${
                              onTarget ? 'bg-accent-primary/[0.06]' : 'hover:bg-white/[0.03]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => toggleAppOnTarget(app)}
                              disabled={!pickerTarget?.enabled}
                              title={
                                pickerTarget
                                  ? onTarget
                                    ? `Remove from ${pickerTarget.name}`
                                    : `Add to ${pickerTarget.name}`
                                  : undefined
                              }
                              className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:cursor-default"
                            >
                              <AppIcon app={app} />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-2">
                                  <span
                                    className={`truncate text-[13px] font-medium ${
                                      assigned ? 'text-text-primary' : 'text-text-secondary'
                                    }`}
                                  >
                                    {app.displayName}
                                  </span>
                                  {app.isGame && (
                                    <span className="shrink-0 rounded bg-accent-primary/10 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-accent-primary">
                                      Game
                                    </span>
                                  )}
                                </span>
                                <span className="flex items-center gap-1.5 truncate text-[11px] text-text-muted">
                                  <span className="truncate">{app.executable}</span>
                                  {status && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span
                                        className={
                                          app.hasAudioSession ? 'text-emerald-400' : undefined
                                        }
                                      >
                                        {status}
                                      </span>
                                    </>
                                  )}
                                </span>
                              </span>
                            </button>

                            {/* Inline track switcher */}
                            <div
                              role="group"
                              aria-label={`Track for ${app.displayName}`}
                              className="flex shrink-0 items-center gap-0.5 rounded-lg bg-background-primary/60 p-0.5 ring-1 ring-inset ring-border"
                            >
                              {tracks.map(t => {
                                const Icon = trackIconFor(t)
                                const isActive = assigned?.id === t.id
                                const isTarget = pickerTargetId === t.id
                                const num = trackNumberById.get(t.id)
                                return (
                                  <button
                                    key={t.id}
                                    type="button"
                                    disabled={!t.enabled && !isActive}
                                    aria-pressed={isActive}
                                    onClick={() =>
                                      isActive
                                        ? removeAppFromTrack(t.id, app.executable)
                                        : assignAppToTrack(t.id, app.executable)
                                    }
                                    title={
                                      isActive
                                        ? `On T${num} · ${t.name} — click to remove`
                                        : t.enabled
                                          ? `Route to T${num} · ${t.name}`
                                          : `T${num} · ${t.name} is disabled`
                                    }
                                    aria-label={
                                      isActive
                                        ? `Remove ${app.displayName} from ${t.name}`
                                        : `Route ${app.displayName} to ${t.name}`
                                    }
                                    className={`grid h-7 w-7 place-items-center rounded-md transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/50 disabled:cursor-not-allowed disabled:opacity-25 ${
                                      isActive
                                        ? 'bg-accent-primary text-background-primary shadow-sm'
                                        : isTarget
                                          ? 'text-text-muted hover:!bg-accent-primary/15 hover:!text-accent-primary group-hover/row:bg-white/[0.06] group-hover/row:text-text-secondary'
                                          : 'text-text-muted/70 hover:bg-white/[0.06] hover:text-text-primary'
                                    }`}
                                  >
                                    <Icon className="h-3.5 w-3.5" />
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Custom .exe footer */}
            <div className="flex flex-wrap items-center gap-2 border-t border-border bg-background-primary/30 px-5 py-3.5">
              <div className="relative min-w-[180px] flex-1">
                <Terminal className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                <input
                  type="text"
                  value={manualExeInput}
                  onChange={e => setManualExeInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      addManualExe(manualExeInput)
                    }
                  }}
                  placeholder="Add any app by .exe name (e.g. myapp.exe)"
                  aria-label="Custom executable name"
                  className={`${INPUT_CLASS} pl-8`}
                />
              </div>
              <button
                type="button"
                onClick={() => pickerTarget && void handleBrowseExecutableForTrack(pickerTarget.id)}
                disabled={!pickerTarget?.enabled}
                className={BUTTON_GHOST}
              >
                <FolderSearch className="h-3.5 w-3.5" />
                Browse…
              </button>
              <button
                type="button"
                onClick={() => addManualExe(manualExeInput)}
                disabled={!manualExeInput.trim() || !pickerTarget?.enabled}
                className={BUTTON_PRIMARY}
              >
                <Plus className="h-3.5 w-3.5" />
                {pickerTarget ? `Add to ${pickerTarget.name}` : 'Add'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
