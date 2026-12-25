import { useSyncExternalStore } from 'react'

// Keep reads synchronous for duplicate requests, but copy a large cache only
// once per burst. React always sees an immutable snapshot.
export function createBatchedCache<T extends object>(values: T) {
  let snapshot = { ...values }
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false

  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (!dirty) return
    dirty = false
    snapshot = { ...values }
    listeners.forEach(listener => listener())
  }

  const publish = (immediate = false) => {
    dirty = true
    if (!listeners.size) return
    if (immediate) flush()
    else timer ??= setTimeout(flush, 32)
  }

  const subscribe = (listener: () => void) => {
    // A publish between render and the first subscription had no timer.
    if (!listeners.size && dirty) flush()
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) flush()
    }
  }
  const getSnapshot = () => {
    // A request may have completed between unmount and remount.
    if (!listeners.size && dirty) flush()
    return snapshot
  }
  function useSnapshot() {
    return useSyncExternalStore(subscribe, getSnapshot)
  }
  return { values, publish, useSnapshot }
}
