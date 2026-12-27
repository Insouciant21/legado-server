/**
 * Offline Storage & Client-side Two-tier Cache Engine
 * Uses IndexedDB for rich structured offline chapter storage,
 * localStorage for bookshelf snapshots and offline reading progress queues.
 */

export interface OfflineChapterRecord {
  key: string // `${sourceId}::${bookUrl}::${chapterUrl}`
  sourceId: string
  bookUrl: string
  chapterUrl: string
  title: string | null
  content: string
  cachedAt: number
  byteSize: number
}

export interface OfflineBookStat {
  sourceId: string
  bookUrl: string
  name?: string
  chapterCount: number
  totalBytes: number
}

export interface OfflineStorageStats {
  books: OfflineBookStat[]
  totalChapters: number
  totalBytes: number
}

const DB_NAME = 'legado_offline_db'
const DB_VERSION = 1
const STORE_CHAPTERS = 'chapters'

const SNAPSHOT_SHELF_KEY = 'legado_shelf_snapshot'
const OFFLINE_PROGRESS_QUEUE_KEY = 'legado_offline_progress_queue'
const OFFLINE_PROGRESS_ITEM_PREFIX = 'legado_offline_progress_item:'
const PROGRESS_CLIENT_ID_KEY = 'legado_progress_client_id'
const PROGRESS_CLIENT_SEQ_PREFIX = 'legado_progress_client_seq:'
const LRU_EVICT_KEY = 'legado_lru_evict_enabled'

const ephemeralClientId = `web-eph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const ephemeralSeqByBook = new Map<string, number>()
const lastConfirmedProgressByBook = new Map<string, { updatedAt: number; sha: string; parsed: string }>()
let activeFlushPromise: Promise<number> | null = null
let flushRequestedAgain = false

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

/**
 * Saves a chapter to client-side IndexedDB offline pool
 */
export async function putOfflineChapter(
  sourceId: string,
  bookUrl: string,
  chapterUrl: string,
  title: string | null,
  content: string,
  version?: string,
): Promise<void> {
  const db = await openDb()
  const key = makeChapterKey(sourceId, bookUrl, chapterUrl, version)
  const byteSize = new Blob([content]).size
  const record: OfflineChapterRecord = {
    key,
    sourceId,
    bookUrl,
    chapterUrl,
    title,
    content,
    cachedAt: Date.now(),
    byteSize,
  }

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite')
      const store = tx.objectStore(STORE_CHAPTERS)
      const req = store.put(record)
      req.onsuccess = () => resolve()
      req.onerror = () => {
        if (req.error && req.error.name === 'QuotaExceededError' && isLruEvictEnabled()) {
          // Attempt automatic LRU eviction and retry once
          void evictLruOfflineBooks(byteSize * 10).then(() => {
            const retryTx = db.transaction(STORE_CHAPTERS, 'readwrite')
            const retryReq = retryTx.objectStore(STORE_CHAPTERS).put(record)
            retryReq.onsuccess = () => resolve()
            retryReq.onerror = () => reject(retryReq.error)
          }).catch(reject)
        } else {
          reject(req.error)
        }
      }
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Retrieves a chapter from client-side IndexedDB offline pool
 */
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
      const store = tx.objectStore(STORE_CHAPTERS)
      const req = store.get(key)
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

/**
 * Returns a Set of cached chapterUrls for a specific book in client IndexedDB
 */
export async function getOfflineChaptersSet(
  sourceId: string,
  bookUrl: string,
  version?: string,
): Promise<Set<string>> {
  const db = await openDb()
  const cleanVersion = version?.trim().toLowerCase()
  const expectedPrefix = cleanVersion ? `${sourceId}::${bookUrl}::v:${cleanVersion}::` : `${sourceId}::${bookUrl}::`

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readonly')
      const store = tx.objectStore(STORE_CHAPTERS)
      const index = store.index('by_book')
      const range = IDBKeyRange.only([sourceId, bookUrl])
      const req = index.openCursor(range)
      const result = new Set<string>()

      req.onsuccess = () => {
        const cursor = req.result
        if (cursor) {
          const record = cursor.value as OfflineChapterRecord
          if (record && record.chapterUrl) {
            const matchesVersion = cleanVersion
              ? record.key.startsWith(expectedPrefix)
              : !record.key.startsWith(`${sourceId}::${bookUrl}::v:`)
            if (matchesVersion) {
              result.add(record.chapterUrl)
            }
          }
          cursor.continue()
        } else {
          resolve(result)
        }
      }
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Calculates storage stats across all offline books
 */
export async function getOfflineStorageStats(): Promise<OfflineStorageStats> {
  const db = await openDb()

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readonly')
      const store = tx.objectStore(STORE_CHAPTERS)
      const req = store.openCursor()
      const bookMap = new Map<string, OfflineBookStat>()
      let totalChapters = 0
      let totalBytes = 0

      req.onsuccess = () => {
        const cursor = req.result
        if (cursor) {
          const record = cursor.value as OfflineChapterRecord
          const bookKey = `${record.sourceId}::${record.bookUrl}`
          const stat = bookMap.get(bookKey) || {
            sourceId: record.sourceId,
            bookUrl: record.bookUrl,
            chapterCount: 0,
            totalBytes: 0,
          }
          stat.chapterCount += 1
          const bytes = record.byteSize || (record.content?.length || 0) * 2
          stat.totalBytes += bytes
          bookMap.set(bookKey, stat)

          totalChapters += 1
          totalBytes += bytes
          cursor.continue()
        } else {
          resolve({
            books: Array.from(bookMap.values()),
            totalChapters,
            totalBytes,
          })
        }
      }
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Clears offline chapters for a specific book
 */
export async function clearOfflineBook(sourceId: string, bookUrl: string): Promise<number> {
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

/**
 * Clears all offline chapters
 */
export async function clearAllOffline(): Promise<void> {
  const db = await openDb()

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_CHAPTERS, 'readwrite')
      const store = tx.objectStore(STORE_CHAPTERS)
      const req = store.clear()
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Automatic LRU Eviction: Removes oldest cached books when storage is tight
 */
export async function evictLruOfflineBooks(targetBytesToFree = 10 * 1024 * 1024): Promise<number> {
  const stats = await getOfflineStorageStats()
  if (stats.books.length <= 1) return 0

  let freed = 0
  for (const book of stats.books) {
    if (freed >= targetBytesToFree) break
    const count = await clearOfflineBook(book.sourceId, book.bookUrl)
    if (count > 0) {
      freed += book.totalBytes
    }
  }
  return freed
}

export function isLruEvictEnabled(): boolean {
  try {
    return localStorage.getItem(LRU_EVICT_KEY) === 'true'
  } catch {
    return false
  }
}

export function setLruEvictEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(LRU_EVICT_KEY, enabled ? 'true' : 'false')
  } catch {
    // ignore
  }
}

/**
 * Bookshelf Snapshot for instant offline display
 */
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

/**
 * Offline Reading Progress Queue
 */
export interface OfflineProgressItem {
  eventId?: string
  sourceId: string
  bookUrl: string
  chapterUrl: string
  chapterIndex: number
  scrollPosition: number
  updatedAt: number
  chapterTitle?: string
  positionMs?: number
  bookKind?: string
  expectedLocalFileSha256?: string
  expectedLocalParsedVersion?: string
  clientId?: string
  clientSeq?: number
}

function generateProgressEventId(seed?: number): string {
  return `${seed ?? Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function progressBookKey(sourceId: string, bookUrl: string): string {
  return `${sourceId}\u0000${bookUrl}`
}

/**
 * 在按书互斥锁内分配客户端标识与严格递增序号：
 * - 当 localStorage 可写时，跨标签页共享 `clientId` 与每书单调递增 `clientSeq`；
 * - 当 localStorage 不可写（配额满/禁用存储）时，切换至本次页面会话独立的 `ephemeralClientId` 与内存计数器，
 *   绝不复用旧持久化 `clientId` 避免刷新页面后序号回退导致合法进度被服务端忽略。
 */
export function nextProgressClientStamp(sourceId: string, bookUrl: string): { clientId: string; clientSeq: number } {
  const bookKey = progressBookKey(sourceId, bookUrl)
  const seqKey = `${PROGRESS_CLIENT_SEQ_PREFIX}${bookKey}`
  try {
    let clientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
    if (!clientId) {
      clientId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      localStorage.setItem(PROGRESS_CLIENT_ID_KEY, clientId)
    }
    const rawSeq = Number.parseInt(localStorage.getItem(seqKey) || '0', 10)
    const persistedSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? rawSeq : 0
    const memPrev = ephemeralSeqByBook.get(bookKey) ?? 0
    const timeBase = Date.now() * 1000 + Math.floor(Math.random() * 1000)
    const nextSeq = Math.max(persistedSeq + 1, memPrev + 1, timeBase)
    localStorage.setItem(seqKey, String(nextSeq))
    ephemeralSeqByBook.set(bookKey, nextSeq)
    return { clientId, clientSeq: nextSeq }
  } catch {
    const nextSeq = Math.max((ephemeralSeqByBook.get(bookKey) ?? 0) + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000))
    ephemeralSeqByBook.set(bookKey, nextSeq)
    return { clientId: ephemeralClientId, clientSeq: nextSeq }
  }
}

function isLocalBookRef(item: { sourceId: string; bookUrl: string }): boolean {
  return item.sourceId === 'loc_book' || item.bookUrl.startsWith('local://')
}

function readUnmigratedLegacyQueue(): OfflineProgressItem[] {
  try {
    const raw = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as OfflineProgressItem[])
      .filter((item) => item && typeof item.sourceId === 'string' && typeof item.bookUrl === 'string')
      .map((item, idx) => ({
        ...item,
        eventId: typeof item.eventId === 'string' && item.eventId.length > 0
          ? item.eventId
          : `legacy-${idx}-${item.updatedAt || 0}`,
      }))
  } catch {
    return []
  }
}

/** 一次性把旧版共享数组队列迁移为按事件独立存储的 key，彻底消除跨标签页写不同书时的数组覆盖。 */
function migrateLegacyOfflineProgressQueue(): void {
  const legacyItems = readUnmigratedLegacyQueue()
  if (legacyItems.length === 0) return
  try {
    for (const item of legacyItems) {
      localStorage.setItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${item.eventId}`, JSON.stringify(item))
    }
    localStorage.removeItem(OFFLINE_PROGRESS_QUEUE_KEY)
  } catch {
    // 存储只读或配额已满时保留原键，后续读/清理路径仍会兼容处理
  }
}

function readOfflineProgressQueue(): OfflineProgressItem[] {
  migrateLegacyOfflineProgressQueue()
  const itemsById = new Map<string, OfflineProgressItem>()
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as OfflineProgressItem
        if (!parsed || typeof parsed.sourceId !== 'string' || typeof parsed.bookUrl !== 'string') continue
        const id = typeof parsed.eventId === 'string' && parsed.eventId.length > 0
          ? parsed.eventId
          : key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
        itemsById.set(id, { ...parsed, eventId: id })
      } catch {
        // ignore corrupted item
      }
    }
  } catch {
    // ignore
  }
  for (const legacy of readUnmigratedLegacyQueue()) {
    if (legacy.eventId && !itemsById.has(legacy.eventId)) {
      itemsById.set(legacy.eventId, legacy)
    }
  }
  return Array.from(itemsById.values()).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
}

function shouldSupersedeExistingItem(
  existing: OfflineProgressItem,
  targetSourceId: string,
  targetBookUrl: string,
  normSha: string,
  normParsed: string,
  maxUpdatedAt?: number,
): boolean {
  if (existing.sourceId !== targetSourceId || existing.bookUrl !== targetBookUrl) return false
  if (maxUpdatedAt !== undefined && (existing.updatedAt || 0) > maxUpdatedAt) return false
  const itemSha = existing.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const itemParsed = existing.expectedLocalParsedVersion?.trim() || ''
  if (itemSha === normSha && itemParsed === normParsed) return true
  if (isLocalBookRef(existing) && (normSha !== '' || normParsed !== '') && (itemSha === '' || itemParsed === '')) {
    return true
  }
  return false
}

function removeLegacyQueueMatching(predicate: (item: OfflineProgressItem) => boolean): void {
  const legacy = readUnmigratedLegacyQueue()
  if (legacy.length === 0) return
  const remaining = legacy.filter((item) => !predicate(item))
  if (remaining.length === legacy.length) return
  try {
    if (remaining.length === 0) {
      localStorage.removeItem(OFFLINE_PROGRESS_QUEUE_KEY)
    } else {
      localStorage.setItem(OFFLINE_PROGRESS_QUEUE_KEY, JSON.stringify(remaining))
    }
  } catch {
    // ignore
  }
}

export function isOfflineProgressPending(eventId?: string): boolean {
  if (!eventId) return false
  try {
    if (localStorage.getItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`) !== null) return true
  } catch {
    // ignore
  }
  return readUnmigratedLegacyQueue().some((item) => item.eventId === eventId)
}

export function isOfflineProgressSupersededInMemory(item: OfflineProgressItem): boolean {
  const confirmed = lastConfirmedProgressByBook.get(progressBookKey(item.sourceId, item.bookUrl))
  if (!confirmed) return false
  return shouldSupersedeExistingItem(
    item,
    item.sourceId,
    item.bookUrl,
    confirmed.sha,
    confirmed.parsed,
    confirmed.updatedAt,
  )
}

export function enqueueOfflineProgress(progress: OfflineProgressItem): { eventId: string; persisted: boolean } {
  const eventId = progress.eventId || generateProgressEventId()
  const entry: OfflineProgressItem = { ...progress, eventId }
  const normSha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = entry.expectedLocalParsedVersion?.trim() || ''

  // 先仅删除同一本书将被取代的旧事件 key（不触碰任何其他书籍的 key，同时释放配额空间）
  try {
    const existing = readOfflineProgressQueue()
    for (const item of existing) {
      if (item.eventId && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
        try {
          localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${item.eventId}`)
        } catch {
          // ignore
        }
      }
    }
    removeLegacyQueueMatching((item) =>
      item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed),
    )
  } catch {
    // ignore
  }

  try {
    localStorage.setItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`, JSON.stringify(entry))
    return { eventId, persisted: true }
  } catch {
    return { eventId, persisted: false }
  }
}

/** 补写已持久化事件的 clientId / clientSeq（在获取按书锁后调用，失败不影响在线提交）。 */
export function updatePersistedOfflineProgressStamp(
  eventId: string,
  clientId: string,
  clientSeq: number,
): void {
  const key = `${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return
    const parsed = JSON.parse(raw) as OfflineProgressItem
    localStorage.setItem(key, JSON.stringify({ ...parsed, clientId, clientSeq }))
  } catch {
    // ignore
  }
}

/**
 * 在线保存成功或确认版本失效后调用：
 * 即使新事件因配额不足未能持久化，也会立即清理并按内存抑制同书更早的旧离线事件，防止随后的 flush 回写旧进度。
 */
export function pruneOfflineProgressBefore(
  sourceId: string,
  bookUrl: string,
  maxUpdatedAt: number,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): void {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const bookKey = progressBookKey(sourceId, bookUrl)
  const prev = lastConfirmedProgressByBook.get(bookKey)
  if (!prev || maxUpdatedAt >= prev.updatedAt) {
    lastConfirmedProgressByBook.set(bookKey, { updatedAt: maxUpdatedAt, sha: normSha, parsed: normParsed })
  }
  try {
    const existing = readOfflineProgressQueue()
    for (const item of existing) {
      if (item.eventId && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, maxUpdatedAt)) {
        try {
          localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${item.eventId}`)
        } catch {
          // ignore
        }
      }
    }
    removeLegacyQueueMatching((item) =>
      shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, maxUpdatedAt),
    )
  } catch {
    // ignore
  }
}

export function removeOfflineProgress(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  eventId?: string,
  expectedLocalParsedVersion?: string,
): void {
  if (eventId) {
    try {
      localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
    } catch {
      // ignore
    }
    removeLegacyQueueMatching((item) => item.eventId === eventId)
    return
  }
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  try {
    const existing = readOfflineProgressQueue()
    for (const item of existing) {
      if (item.eventId && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed)) {
        try {
          localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${item.eventId}`)
        } catch {
          // ignore
        }
      }
    }
    removeLegacyQueueMatching((item) => shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed))
  } catch {
    // ignore
  }
}

async function runFlushOfflineProgressOnce(
  sendProgressApi: (item: OfflineProgressItem) => Promise<any>,
): Promise<number> {
  try {
    const snapshot = readOfflineProgressQueue()
    if (!snapshot.length) return 0

    let flushedCount = 0
    for (const item of snapshot) {
      if (item.eventId && !isOfflineProgressPending(item.eventId)) {
        continue
      }
      if (isOfflineProgressSupersededInMemory(item)) {
        removeOfflineProgress(
          item.sourceId,
          item.bookUrl,
          item.expectedLocalFileSha256,
          item.eventId,
          item.expectedLocalParsedVersion,
        )
        continue
      }
      try {
        const res = await sendProgressApi(item)
        if (res === null) {
          continue
        }
        flushedCount++
        // 幂等兜底移除（即使调用方未在串行任务内移除，也能按 eventId 精确清理）
        removeOfflineProgress(
          item.sourceId,
          item.bookUrl,
          item.expectedLocalFileSha256,
          item.eventId,
          item.expectedLocalParsedVersion,
        )
      } catch (err) {
        // 409 (如 local_file_version_mismatch) 代表服务端已替换或重解析版本，仅丢弃当前陈旧事件
        const status = (err as { status?: number } | null)?.status
        if (status === 409) {
          removeOfflineProgress(
            item.sourceId,
            item.bookUrl,
            item.expectedLocalFileSha256,
            item.eventId,
            item.expectedLocalParsedVersion,
          )
        }
      }
    }

    return flushedCount
  } catch {
    return 0
  }
}

export function flushOfflineProgress(
  sendProgressApi: (item: OfflineProgressItem) => Promise<any>,
): Promise<number> {
  if (activeFlushPromise) {
    flushRequestedAgain = true
    return activeFlushPromise
  }
  activeFlushPromise = (async () => {
    let total = 0
    try {
      do {
        flushRequestedAgain = false
        total += await runFlushOfflineProgressOnce(sendProgressApi)
      } while (flushRequestedAgain)
      return total
    } finally {
      activeFlushPromise = null
    }
  })()
  return activeFlushPromise
}

/**
 * 4-concurrency sliding window offline chapter downloader
 */
export async function downloadChaptersToOffline(
  sourceId: string,
  bookUrl: string,
  chapters: Array<{ index: number; title: string; url: string }>,
  fetchChapterContent: (chapterUrl: string) => Promise<{ title?: string | null; content: string }>,
  onProgress?: (completed: number, total: number) => void,
  signal?: AbortSignal,
  version?: string,
): Promise<{ successful: number; failed: number }> {
  const existingSet = await getOfflineChaptersSet(sourceId, bookUrl, version)
  const remaining = chapters.filter((c) => !existingSet.has(c.url))
  const total = remaining.length

  if (total === 0) {
    onProgress?.(chapters.length, chapters.length)
    return { successful: 0, failed: 0 }
  }

  const CONCURRENCY = 4
  let completed = 0
  let successful = 0
  let failed = 0
  let currentIndex = 0

  const runWorker = async (): Promise<void> => {
    while (currentIndex < remaining.length) {
      if (signal?.aborted) break
      const item = remaining[currentIndex++]
      if (!item) break

      try {
        const result = await fetchChapterContent(item.url)
        if (result && result.content) {
          await putOfflineChapter(sourceId, bookUrl, item.url, result.title || item.title, result.content, version)
          successful++
        } else {
          failed++
        }
      } catch (err) {
        if (signal?.aborted) break
        failed++
      } finally {
        completed++
        onProgress?.(existingSet.size + completed, chapters.length)
      }
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, remaining.length) }, () => runWorker())
  await Promise.all(workers)

  return { successful, failed }
}
