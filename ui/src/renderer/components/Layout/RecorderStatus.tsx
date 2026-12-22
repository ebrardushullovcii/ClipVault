import { useEffect, useState } from 'react'
import type { RecorderStatusInfo } from '../../types/electron'

// Whether ClipVault is recording right now. Nothing else in the window would
// tell you that it is not.
export const RecorderStatus: React.FC = () => {
  const [status, setStatus] = useState<RecorderStatusInfo | null>(null)

  useEffect(() => {
    void window.electronAPI.getRecorderStatus().then(setStatus)
    return window.electronAPI.on('recorder:status', data => setStatus(data as RecorderStatusInfo))
  }, [])

  if (!status) return null

  const dot = status.recording ? 'bg-red-500' : status.running ? 'bg-amber-400' : 'bg-text-muted'
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-text-secondary" role="status">
      <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} />
      <span className="max-w-56 truncate" title={status.text}>
        {status.text}
      </span>
      {!status.running && (
        <button
          onClick={() => void window.electronAPI.restartBackend()}
          className="btn-secondary px-2 py-1 text-xs"
        >
          Start
        </button>
      )}
    </div>
  )
}
