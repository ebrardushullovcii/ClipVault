import { useState, useEffect, useCallback, useRef } from 'react'

interface LibraryState {
  searchQuery: string
  viewMode: 'grid' | 'list'
  sortBy: 'date' | 'size' | 'name' | 'favorite'
  sortDirection: 'asc' | 'desc'
  filterBy: 'all' | 'favorites' | 'recent'
  showFavoritesOnly: boolean
  selectedTag: string | null
  selectedGame: string | null
  scrollPosition: number
}

const STORAGE_KEY = 'clipvault_library_state'
const SCROLL_SAVE_DELAY_MS = 250

const parseStoredState = (raw: string): Partial<LibraryState> => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const data = parsed as Record<string, unknown>
    const next: Partial<LibraryState> = {}
    if (typeof data.searchQuery === 'string') next.searchQuery = data.searchQuery
    if (data.viewMode === 'grid' || data.viewMode === 'list') next.viewMode = data.viewMode
    if (
      data.sortBy === 'date' ||
      data.sortBy === 'size' ||
      data.sortBy === 'name' ||
      data.sortBy === 'favorite'
    ) {
      next.sortBy = data.sortBy
    }
    if (data.sortDirection === 'asc' || data.sortDirection === 'desc') {
      next.sortDirection = data.sortDirection
    }
    if (data.filterBy === 'all' || data.filterBy === 'favorites' || data.filterBy === 'recent') {
      next.filterBy = data.filterBy
    }
    if (typeof data.showFavoritesOnly === 'boolean') next.showFavoritesOnly = data.showFavoritesOnly
    if (typeof data.selectedTag === 'string' || data.selectedTag === null) {
      next.selectedTag = data.selectedTag
    }
    if (typeof data.selectedGame === 'string' || data.selectedGame === null) {
      next.selectedGame = data.selectedGame
    }
    if (typeof data.scrollPosition === 'number') next.scrollPosition = data.scrollPosition
    return next
  } catch {
    return {}
  }
}

export const useLibraryState = () => {
  const [state, setState] = useState<LibraryState>({
    searchQuery: '',
    viewMode: 'grid',
    sortBy: 'date',
    sortDirection: 'desc',
    filterBy: 'all',
    showFavoritesOnly: false,
    selectedTag: null,
    selectedGame: null,
    scrollPosition: 0,
  })

  const [isRestored, setIsRestored] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  // Kept out of state: scrolling must not render the library or write to storage on every event.
  const scrollPositionRef = useRef(0)
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestStateRef = useRef(state)
  latestStateRef.current = state

  // Load state from localStorage on mount
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      if (saved) {
        const parsed = parseStoredState(saved)
        scrollPositionRef.current = parsed.scrollPosition ?? 0
        setState(prev => ({
          ...prev,
          ...parsed,
          // Don't restore scroll position immediately, we'll do it after render
        }))
      }
    } catch (error) {
      console.error('[LibraryState] Failed to restore state:', error)
    }
    setIsRestored(true)
  }, [])

  // Restore scroll position after content loads
  useEffect(() => {
    if (isRestored && scrollRef.current) {
      try {
        const saved = localStorage.getItem(STORAGE_KEY)
        if (saved) {
          const parsed = parseStoredState(saved)
          const scrollPosition = parsed.scrollPosition
          if (typeof scrollPosition === 'number' && scrollPosition > 0) {
            // Small delay to ensure content is rendered
            setTimeout(() => {
              if (scrollRef.current) {
                scrollRef.current.scrollTop = scrollPosition
              }
            }, 100)
          }
        }
      } catch (error) {
        console.error('[LibraryState] Failed to restore scroll:', error)
      }
    }
  }, [isRestored])

  // Save state to localStorage
  const saveState = useCallback((newState: Partial<LibraryState>) => {
    setState(prev => {
      const updated = { ...prev, ...newState, scrollPosition: scrollPositionRef.current }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated))
      } catch (error) {
        console.error('[LibraryState] Failed to save state:', error)
      }
      return updated
    })
  }, [])

  const flushScrollPosition = useCallback(() => {
    if (!scrollSaveTimerRef.current) return
    clearTimeout(scrollSaveTimerRef.current)
    scrollSaveTimerRef.current = null
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...latestStateRef.current, scrollPosition: scrollPositionRef.current })
      )
    } catch (error) {
      console.error('[LibraryState] Failed to save scroll position:', error)
    }
  }, [])

  // Save scroll position once scrolling pauses, or when the page is reloaded before that
  const saveScrollPosition = useCallback(() => {
    if (!scrollRef.current) return
    scrollPositionRef.current = scrollRef.current.scrollTop
    if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current)
    scrollSaveTimerRef.current = setTimeout(flushScrollPosition, SCROLL_SAVE_DELAY_MS)
  }, [flushScrollPosition])

  useEffect(() => {
    window.addEventListener('pagehide', flushScrollPosition)
    return () => {
      window.removeEventListener('pagehide', flushScrollPosition)
      flushScrollPosition()
    }
  }, [flushScrollPosition])

  // Update individual state values
  const setSearchQuery = useCallback(
    (value: string) => {
      saveState({ searchQuery: value })
    },
    [saveState]
  )

  const setViewMode = useCallback(
    (value: 'grid' | 'list') => {
      saveState({ viewMode: value })
    },
    [saveState]
  )

  const setSortBy = useCallback(
    (value: 'date' | 'size' | 'name' | 'favorite') => {
      saveState({ sortBy: value })
    },
    [saveState]
  )

  const setFilterBy = useCallback(
    (value: 'all' | 'favorites' | 'recent') => {
      saveState({ filterBy: value })
    },
    [saveState]
  )

  const setShowFavoritesOnly = useCallback(
    (value: boolean) => {
      saveState({ showFavoritesOnly: value })
    },
    [saveState]
  )

  const toggleSortDirection = useCallback(() => {
    saveState({ sortDirection: state.sortDirection === 'asc' ? 'desc' : 'asc' })
  }, [saveState, state.sortDirection])

  const setSelectedTag = useCallback(
    (value: string | null) => {
      saveState({ selectedTag: value })
    },
    [saveState]
  )

  const setSelectedGame = useCallback(
    (value: string | null) => {
      saveState({ selectedGame: value })
    },
    [saveState]
  )

  return {
    state,
    scrollRef,
    isRestored,
    setSearchQuery,
    setViewMode,
    setSortBy,
    toggleSortDirection,
    setFilterBy,
    setShowFavoritesOnly,
    setSelectedTag,
    setSelectedGame,
    saveScrollPosition,
  }
}
