/**
 * Client-side Offline Chapter Cache (IndexedDB) & Bookshelf Snapshot (localStorage).
 */

interface OfflineChapterRecord {
  key: string // `${sourceId}::${bookUrl}::${chapterUrl}`
  sourceId: string
  bookUrl: string
  chapterUrl: string
  title: string | null
  content: string
  cachedAt: number
  byteSize: number
  chapterIndex?: number
  localVersion?: string
}

export interface OfflineCachedTocChapter {
  index: number
  title: string
  url: string
  isVolume?: boolean
}

export interface OfflineBookToc {
  chapters: OfflineCachedTocChapter[]
  updatedAt: number
}

const DB_NAME = 'legado_offline_db'
const DB_VERSION = 1
const STORE_CHAPTERS = 'chapters'
const SNAPSHOT_SHELF_KEY = 'legado_shelf_snapshot'
const TOC_CACHE_KEY = 'legado_offline_toc_v1'
const MAX_CACHED_BOOK_TOCS = 30

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB not supported in current environment'))
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_CHAPTERS)) {
        const store = db.createObjectStore(STORE_CHAPTERS, { keyPath: 'key' })
        store.createIndex('by_book', ['sourceId', 'bookUrl'], { unique: false })
        store.createIndex('by_cached_at', 'cachedAt', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return dbPromise
}

function makeChapterKey(sourceId: string, bookUrl: string, chapterUrl: string, version?: string): string {
  const cleanVersion = version?.trim().toLowerCase()
  return cleanVersion
    ? `${sourceId}::${bookUrl}::v:${cleanVersion}::${chapterUrl}`
    : `${sourceId}::${bookUrl}::${chapterUrl}`
}

/** Saves a chapter to client-side IndexedDB offline pool. */
export async function putOfflineChapter(
  sourceId: string,
  bookUrl: string,
  chapterUrl: string,
  title: string | null,
  content: string,
  version?: string,
  chapterIndex?: number,
): Promise<void> {
  const db = await openDb()
  const key = makeChapterKey(sourceId, bookUrl, chapterUrl, version)
  const byteSize = new Blob([content]).size
  const cleanVersion = version?.trim().toLowerCase()
  const record: OfflineChapterRecord = {
    key,
    sourceId,
    bookUrl,
    chapterUrl,
    title,
    content,
    cachedAt: Date.now(),
    byteSize,
    ...(typeof chapterIndex === 'number' && Number.isInteger(chapterIndex) && chapterIndex >= 0 ? { chapterIndex } : {}),
    ...(cleanVersion ? { localVersion: cleanVersion } : {}),
  }

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite')
      const req = tx.objectStore(STORE_CHAPTERS).put(record)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

/** Lists cached chapter URLs/metadata for a book from IndexedDB (without loading content bodies). */
export async function listOfflineBookChapters(
  sourceId: string,
  bookUrl: string,
  version?: string,
): Promise<Array<{ url: string; title: string | null; chapterIndex?: number; cachedAt: number }>> {
  try {
    const db = await openDb()
    const cleanVersion = version?.trim().toLowerCase()
    const prefix = cleanVersion
      ? `${sourceId}::${bookUrl}::v:${cleanVersion}::`
      : `${sourceId}::${bookUrl}::`
    return await new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_CHAPTERS, 'readonly')
        const req = tx.objectStore(STORE_CHAPTERS).index('by_book').openCursor(IDBKeyRange.only([sourceId, bookUrl]))
        const out: Array<{ url: string; title: string | null; chapterIndex?: number; cachedAt: number }> = []
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve(out)
            return
          }
          const value = cursor.value as OfflineChapterRecord | undefined
          if (value && typeof value.key === 'string' && value.key.startsWith(prefix) && value.chapterUrl && value.content) {
            out.push({
              url: value.chapterUrl,
              title: value.title ?? null,
              chapterIndex: typeof value.chapterIndex === 'number' && Number.isInteger(value.chapterIndex) && value.chapterIndex >= 0 ? value.chapterIndex : undefined,
              cachedAt: typeof value.cachedAt === 'number' ? value.cachedAt : 0,
            })
          }
          cursor.continue()
        }
        req.onerror = () => reject(req.error)
      } catch (err) {
        reject(err)
      }
    })
  } catch {
    return []
  }
}

/** Retrieves a chapter from client-side IndexedDB offline pool. */
export async function getOfflineChapter(
  sourceId: string,
  bookUrl: string,
  chapterUrl: string,
  version?: string,
): Promise<{ title: string | null; content: string } | null> {
  const db = await openDb()
  const key = makeChapterKey(sourceId, bookUrl, chapterUrl, version)

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readonly')
      const req = tx.objectStore(STORE_CHAPTERS).get(key)
      req.onsuccess = () => {
        const record = req.result as OfflineChapterRecord | undefined
        if (record && record.content) {
          resolve({ title: record.title, content: record.content })
        } else {
          resolve(null)
        }
      }
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

function readTocMap(): Record<string, OfflineBookToc> {
  try {
    const raw = localStorage.getItem(TOC_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, OfflineBookToc> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, OfflineBookToc> = {}
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || !Array.isArray(entry.chapters) || entry.chapters.length === 0) continue
      const chapters = entry.chapters.filter(
        (c): c is OfflineCachedTocChapter =>
          Boolean(c) && typeof c.url === 'string' && c.url.trim() !== '' && typeof c.title === 'string' && typeof c.index === 'number' && Number.isInteger(c.index),
      ).map(c => ({
        index: c.index,
        title: c.title,
        url: c.url,
        ...(c.isVolume ? { isVolume: true } : {}),
      }))
      if (chapters.length > 0) out[key] = { chapters, updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0 }
    }
    return out
  } catch {
    return {}
  }
}

function makeTocCacheKey(sourceId: string, bookUrl: string, version?: string): string {
  const cleanVersion = version?.trim().toLowerCase()
  return cleanVersion ? `${sourceId}::${bookUrl}::v:${cleanVersion}` : `${sourceId}::${bookUrl}`
}

/** Caches the last known non-empty TOC for offline chapter URL reconstruction. */
export function putOfflineBookToc(
  sourceId: string,
  bookUrl: string,
  chapters: OfflineCachedTocChapter[],
  version?: string,
): void {
  if (!sourceId || !bookUrl || !Array.isArray(chapters) || chapters.length === 0) return
  try {
    const map = readTocMap()
    const key = makeTocCacheKey(sourceId, bookUrl, version)
    map[key] = {
      updatedAt: Date.now(),
      chapters: chapters.map(c => ({
        index: c.index,
        title: c.title,
        url: c.url,
        ...(c.isVolume ? { isVolume: true } : {}),
      })),
    }
    const keys = Object.keys(map).sort((a, b) => map[b].updatedAt - map[a].updatedAt)
    const trimmed: Record<string, OfflineBookToc> = {}
    for (const k of keys.slice(0, MAX_CACHED_BOOK_TOCS)) trimmed[k] = map[k]
    localStorage.setItem(TOC_CACHE_KEY, JSON.stringify(trimmed))
  } catch {
    // Offline TOC cache is best-effort; quota failures must never break online reading.
  }
}

export function getOfflineBookToc(
  sourceId: string,
  bookUrl: string,
  version?: string,
): OfflineBookToc | null {
  const map = readTocMap()
  return map[makeTocCacheKey(sourceId, bookUrl, version)] ?? null
}

/** Clears offline chapters for a specific book. */
export async function clearOfflineBook(sourceId: string, bookUrl: string): Promise<number> {
  try {
    const map = readTocMap()
    let changed = false
    for (const key of Object.keys(map)) {
      if (key === `${sourceId}::${bookUrl}` || key.startsWith(`${sourceId}::${bookUrl}::v:`)) {
        delete map[key]
        changed = true
      }
    }
    if (changed) {
      const remaining = Object.keys(map)
      if (remaining.length === 0) localStorage.removeItem(TOC_CACHE_KEY)
      else localStorage.setItem(TOC_CACHE_KEY, JSON.stringify(map))
    }
  } catch {
    // ignore localStorage cleanup failures
  }
  const db = await openDb()

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite')
      const store = tx.objectStore(STORE_CHAPTERS)
      const index = store.index('by_book')
      const range = IDBKeyRange.only([sourceId, bookUrl])
      const req = index.openKeyCursor(range)
      const keysToDelete: IDBValidKey[] = []

      req.onsuccess = () => {
        const cursor = req.result
        if (cursor) {
          keysToDelete.push(cursor.primaryKey)
          cursor.continue()
        } else {
          for (const key of keysToDelete) {
            store.delete(key)
          }
          resolve(keysToDelete.length)
        }
      }
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

/** Bookshelf Snapshot for instant offline display. */
export function saveShelfSnapshot(items: any[]): void {
  try {
    localStorage.setItem(SNAPSHOT_SHELF_KEY, JSON.stringify({
      items,
      updatedAt: Date.now(),
    }))
  } catch {
    // ignore
  }
}

export function getShelfSnapshot(): any[] | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_SHELF_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.items) ? parsed.items : null
  } catch {
    return null
  }
}
