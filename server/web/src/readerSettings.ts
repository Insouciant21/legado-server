export type ReaderTheme = 'light' | 'paper' | 'dark'

export type ReaderSettings = {
  theme: ReaderTheme
}

const storageKey = 'legado-reader-settings-v2'
export type MediaBookKind = 'comic' | 'audio'

export type ReaderSessionState = {
  book: {
    bookKind?: string
    bookUrl?: string
    details?: { sourceId?: string; name?: string; tocUrl?: string }
    chapters?: unknown[]
  }
  index: number
  /** Marks sessions written by builds that keep progress synced during reading. */
  positionSynced?: boolean
}
export type MediaReaderState = ReaderSessionState

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function isRestorableReaderState(value: unknown): value is ReaderSessionState {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<ReaderSessionState>
  const book = state.book
  if (!book || typeof book !== 'object') return false
  if (!isNonNegativeInteger(state.index)) return false
  if (typeof book.bookUrl !== 'string' || book.bookUrl.trim().length === 0) return false
  const details = book.details
  if (!details || typeof details !== 'object') return false
  if (typeof details.sourceId !== 'string' || details.sourceId.trim().length === 0) return false
  if (typeof details.name !== 'string') return false
  if (!Array.isArray(book.chapters) || book.chapters.length === 0) return false
  return book.chapters.every(chapter => {
    if (!chapter || typeof chapter !== 'object') return false
    const item = chapter as { title?: unknown; url?: unknown }
    return typeof item.title === 'string' && item.title.trim().length > 0 && typeof item.url === 'string' && item.url.trim().length > 0
  })
}
export const isMediaReaderState = isRestorableReaderState

export const READER_SESSION_STORAGE_KEY = 'legado-open-book-v1'

export function clearReaderSessionIfMatches(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  key: string,
  match: { sourceId: string; bookUrl: string; localFileSha256?: string; localParsedVersion?: string },
): void {
  try {
    const raw = storage.getItem(key)
    if (!raw) return
    const parsed = JSON.parse(raw) as {
      book?: { details?: { sourceId?: string }; bookUrl?: string; localFileSha256?: string; localParsedVersion?: string }
    } | null
    const book = parsed?.book
    if (!book || book.details?.sourceId !== match.sourceId || book.bookUrl !== match.bookUrl) return
    if (match.localFileSha256 !== undefined && (book.localFileSha256 || undefined) !== (match.localFileSha256 || undefined)) return
    if (match.localParsedVersion !== undefined && (book.localParsedVersion || undefined) !== (match.localParsedVersion || undefined)) return
    storage.removeItem(key)
  } catch {
    // Session cleanup is best-effort and must never break error handling.
  }
}

export function clearExactLegacyReaderSession(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  key: string,
  snapshot: {
    book: {
      details?: { sourceId?: string }
      bookUrl?: string
      localFileSha256?: string
      localParsedVersion?: string
      progress?: { chapterUrl?: string; chapterIndex?: number; updatedAt?: number }
    }
    index: number
  },
): void {
  try {
    const raw = storage.getItem(key)
    if (!raw) return
    const parsed = JSON.parse(raw) as {
      index?: number
      positionSynced?: boolean
      book?: {
        details?: { sourceId?: string }
        bookUrl?: string
        localFileSha256?: string
        localParsedVersion?: string
        progress?: { chapterUrl?: string; chapterIndex?: number; updatedAt?: number }
      }
    } | null
    const b = parsed?.book
    const sb = snapshot.book
    if (!b || !parsed || parsed.positionSynced) return
    if (b.details?.sourceId !== sb.details?.sourceId || b.bookUrl !== sb.bookUrl) return
    if ((b.localFileSha256 || '') !== (sb.localFileSha256 || '')) return
    if ((b.localParsedVersion || '') !== (sb.localParsedVersion || '')) return
    if (parsed.index !== snapshot.index) return
    if ((b.progress?.chapterUrl || '') !== (sb.progress?.chapterUrl || '')) return
    if (b.progress?.chapterIndex !== sb.progress?.chapterIndex) return
    if ((b.progress?.updatedAt ?? 0) !== (sb.progress?.updatedAt ?? 0)) return
    storage.removeItem(key)
  } catch {
    // Best-effort storage cleanup.
  }
}

export function loadMediaReaderState<T extends MediaReaderState>(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  key: string,
): T | null {
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isRestorableReaderState(parsed)) return parsed as T
    } catch {
      // Fall through and remove malformed state.
    }
    try {
      storage.removeItem(key)
    } catch {
      // Cleanup must never turn stale reader state into a startup error.
    }
    return null
  } catch {
    // Privacy modes and storage permission failures must recover to the shelf.
    return null
  }
}

export const defaultReaderSettings: ReaderSettings = {
  theme: 'light',
}

export function loadReaderSettings(): ReaderSettings {
  try {
    const raw = window.localStorage.getItem(storageKey) || window.localStorage.getItem('legado-reader-settings-v1')
    const saved = JSON.parse(raw ?? '{}') as Partial<ReaderSettings>
    return {
      theme: saved.theme === 'paper' || saved.theme === 'dark' ? saved.theme : defaultReaderSettings.theme,
    }
  } catch {
    return defaultReaderSettings
  }
}

export function saveReaderSettings(settings: ReaderSettings): void {
  window.localStorage.setItem(storageKey, JSON.stringify(settings))
}



