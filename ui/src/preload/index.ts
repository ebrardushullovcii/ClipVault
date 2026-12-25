import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import type {
  AppSettings,
  ClipMetadata,
  ElectronAPI,
  ExportParams,
  TrimInPlaceParams,
} from '../renderer/types/electron'

// Expose protected methods to renderer process
const electronAPI: ElectronAPI = {
  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:save', settings),
  restartBackend: () => ipcRenderer.invoke('backend:restart'),
  getRecorderStatus: () => ipcRenderer.invoke('recorder:getStatus'),
  setStartup: (enabled: boolean) => ipcRenderer.invoke('settings:setStartup', enabled),

  // System
  getMonitors: () => ipcRenderer.invoke('system:getMonitors'),
  getGpuVendors: () => ipcRenderer.invoke('system:getGpuVendors'),
  getCaptureWindows: () => ipcRenderer.invoke('system:getCaptureWindows'),
  getAudioDevices: (type: 'output' | 'input') => ipcRenderer.invoke('audio:getDevices', type),
  getAudioApps: () => ipcRenderer.invoke('audio:getApps'),

  // Clips
  getClipsList: () => ipcRenderer.invoke('clips:getList'),
  getClipPaths: () => ipcRenderer.invoke('clips:getPaths'),
  getClip: (clipId: string) => ipcRenderer.invoke('clips:get', clipId),
  saveClipMetadata: (clipId: string, metadata: ClipMetadata) =>
    ipcRenderer.invoke('clips:saveMetadata', clipId, metadata),
  deleteClip: (clipId: string) => ipcRenderer.invoke('clips:delete', clipId),
  generateThumbnail: (
    clipId: string,
    videoPath: string,
    cutMs: number,
    visible?: boolean,
    forceRefresh?: boolean
  ) =>
    ipcRenderer.invoke('clips:generateThumbnail', clipId, videoPath, cutMs, visible, forceRefresh),
  getExistingThumbnails: () => ipcRenderer.invoke('clips:getExistingThumbnails'),
  getVideoMetadata: (videoPath: string) => ipcRenderer.invoke('clips:getVideoMetadata', videoPath),

  // Audio tracks
  extractAudioTracks: (
    clipId: string,
    videoPath: string,
    options?: { forceReextract?: boolean; trackIndices?: number[] }
  ) => ipcRenderer.invoke('audio:extractTracks', clipId, videoPath, options),
  cancelAudioExtraction: (clipId: string) => ipcRenderer.invoke('audio:cancelExtraction', clipId),

  // Video loading
  getVideoFileUrl: (filename: string) => ipcRenderer.invoke('video:getFileUrl', filename),

  // Export preview
  showExportPreview: (filePath: string) => ipcRenderer.invoke('export:showPreview', filePath),

  // System
  openClipsFolder: () => ipcRenderer.invoke('system:openFolder'),

  // Dialog API
  dialog: {
    openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
    openExecutable: () => ipcRenderer.invoke('dialog:openExecutable'),
  },

  editor: {
    exportClip: (params: ExportParams) => ipcRenderer.invoke('editor:exportClip', params),
    trimInPlace: (params: TrimInPlaceParams) => ipcRenderer.invoke('editor:trimInPlace', params),
    loadState: (clipId: string) => ipcRenderer.invoke('editor:loadState', clipId),
  },

  // Games database
  getGamesDatabase: () => ipcRenderer.invoke('games:getDatabase'),

  // Event listener
  on: (channel: string, callback: (data: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on(channel, listener)
    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  },
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)
