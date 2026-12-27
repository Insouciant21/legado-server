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
const OFFLINE_PROGRESS_SLOT_PREFIX = 'legado_offline_progress_slot:'
const OFFLINE_PROGRESS_EXIT_PREFIX = 'legado_offline_progress_exit:'
const PROGRESS_CLIENT_ID_KEY = 'legado_progress_client_id'
const PROGRESS_CLIENT_SEQ_PREFIX = 'legado_progress_client_seq:'
const LRU_EVICT_KEY = 'legado_lru_evict_enabled'

const currentTabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const ephemeralClientId = `web-eph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const ephemeralSeqByBook = new Map<string, number>()

type ConfirmedBookWatermark = {
  sha: string
  parsed: string
  pruneLegacy: boolean
  maxSeqByClientId: Map<string, number>
  supersededEventIds: Set<string>
}

const lastConfirmedProgressByBook = new Map<string, ConfirmedBookWatermark>()
const pendingExitCountBySlot = new Map<string, number>()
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

function progressSlotKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_SLOT_PREFIX}${encodeURIComponent(sourceId)}:${encodeURIComponent(bookUrl)}:${encodeURIComponent(normSha)}:${encodeURIComponent(normParsed)}`
}

function progressExitKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_EXIT_PREFIX}${encodeURIComponent(sourceId)}:${encodeURIComponent(bookUrl)}:${encodeURIComponent(normSha)}:${encodeURIComponent(normParsed)}`
}

export type ProgressClientStamp = {
  clientId: string
  clientSeq: number
  /** 附带当前已知的全部关联客户端水位（含持久与临时双向切换），确保恢复存储空间后也能淘汰临时客户端遗留事件。 */
  extraWatermarks?: Array<{ clientId: string; clientSeq: number }>
}

/**
 * 在按书短期登记锁内分配客户端标识与严格递增序号（不等待网络请求）：
 * - 当 localStorage 可写时，跨标签页共享 `clientId` 与每书单调递增 `clientSeq`，并附带本会话曾用临时客户端水位；
 * - 当 localStorage 不可写（配额满/禁用存储）时，切换至本次页面会话独立的 `ephemeralClientId` 与内存计数器，
 *   并附带可读的持久客户端水位，双向覆盖“持久→临时”与“临时→持久”切换。
 */
export function nextProgressClientStamp(sourceId: string, bookUrl: string): ProgressClientStamp {
  const bookKey = progressBookKey(sourceId, bookUrl)
  const seqKey = `${PROGRESS_CLIENT_SEQ_PREFIX}${bookKey}`
  let readableClientId = ''
  let readableSeq = 0
  try {
    readableClientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
    const rawSeq = Number.parseInt(localStorage.getItem(seqKey) || '0', 10)
    readableSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? rawSeq : 0
  } catch {
    // storage unreadable
  }
  const prevEphemeralSeq = ephemeralSeqByBook.get(bookKey) ?? 0
  try {
    let clientId = readableClientId
    if (!clientId) {
      clientId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      localStorage.setItem(PROGRESS_CLIENT_ID_KEY, clientId)
    }
    const timeBase = Date.now() * 1000 + Math.floor(Math.random() * 1000)
    const nextSeq = Math.max(readableSeq + 1, prevEphemeralSeq + 1, timeBase)
    localStorage.setItem(seqKey, String(nextSeq))
    ephemeralSeqByBook.set(bookKey, nextSeq)
    const extraWatermarks = prevEphemeralSeq > 0
      ? [{ clientId: ephemeralClientId, clientSeq: prevEphemeralSeq }]
      : undefined
    return { clientId, clientSeq: nextSeq, extraWatermarks }
  } catch {
    const nextSeq = Math.max(prevEphemeralSeq + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000))
    ephemeralSeqByBook.set(bookKey, nextSeq)
    const extraWatermarks = readableClientId && readableSeq > 0
      ? [{ clientId: readableClientId, clientSeq: readableSeq }]
      : undefined
    return {
      clientId: ephemeralClientId,
      clientSeq: nextSeq,
      extraWatermarks,
    }
  }
}

function isLocalBookRef(item: { sourceId: string; bookUrl: string }): boolean {
  return item.sourceId === 'loc_book' || item.bookUrl.startsWith('local://')
}

type StoredExitProgress = {
  exitId: string
  originTabId: string
  createdAt: number
  item: OfflineProgressItem
}

/**
 * 页面退出（pagehide/visibilitychange）同步兜底记录：
 * 在等待异步跨标签页登记锁前同步写入独立 `exit:` 槽位（若配额满则静默跳过，绝不触碰已持久化的主槽位）；
 * 正常完成登记后立即移除，且 `flushOfflineProgress` 绝不直接补发未定序的 `exit:` 记录。
 */
export function writeSyncExitProgress(progress: OfflineProgressItem): string | null {
  const exitId = generateProgressEventId()
  const key = progressExitKey(
    progress.sourceId,
    progress.bookUrl,
    progress.expectedLocalFileSha256,
    progress.expectedLocalParsedVersion,
  )
  pendingExitCountBySlot.set(key, (pendingExitCountBySlot.get(key) ?? 0) + 1)
  const payload: StoredExitProgress = {
    exitId,
    originTabId: currentTabId,
    createdAt: Date.now(),
    item: progress,
  }
  try {
    localStorage.setItem(key, JSON.stringify(payload))
    return exitId
  } catch {
    return null
  }
}

export function clearSyncExitProgress(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
  exitId?: string | null,
): void {
  const key = progressExitKey(sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion)
  const left = (pendingExitCountBySlot.get(key) ?? 1) - 1
  if (left <= 0) pendingExitCountBySlot.delete(key)
  else pendingExitCountBySlot.set(key, left)
  if (!exitId) return
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return
    const parsed = JSON.parse(raw) as StoredExitProgress
    if (parsed?.exitId === exitId) {
      localStorage.removeItem(key)
    }
  } catch {
    // ignore
  }
}

/**
 * 在按书 FIFO 跨标签页登记锁内提升因页面退出而遗留的 `exit:` 同步记录：
 * - 因为 `legado-progress-reg:<book>` 严格 FIFO，若原标签页仍存活则其登记任务必先执行并删除 `exit:`，
 *   本函数进锁后看到 `exit:` 已消失便自动跳过，绝不重复定序或抢跑；
 * - 若原标签页确实在进锁前已被销毁，浏览器立即释放其锁队列，本函数进锁后安全为其分配正式 `(clientId, clientSeq)` 并落盘到主槽位。
 */
async function promoteOrphanedExitProgress(): Promise<void> {
  const exitEntries: Array<{ key: string; record: StoredExitProgress }> = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (!parsed || !parsed.item || typeof parsed.item.sourceId !== 'string' || typeof parsed.item.bookUrl !== 'string') {
          continue
        }
        if (parsed.originTabId === currentTabId) continue
        exitEntries.push({ key, record: parsed })
      } catch {
        // ignore corrupted exit record
      }
    }
  } catch {
    return
  }
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { locks?: { request?: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }).locks
    : undefined
  for (const { key, record } of exitEntries) {
    const { item } = record
    const lockName = `legado-progress-reg:${item.sourceId}\u0000${item.bookUrl}`
    const runPromote = async () => {
      try {
        const latestExitRaw = localStorage.getItem(key)
        if (!latestExitRaw) return
        const latestRecord = JSON.parse(latestExitRaw) as StoredExitProgress
        if (!latestRecord || latestRecord.exitId !== record.exitId || latestRecord.originTabId === currentTabId) return
        const slotKey = progressSlotKey(
          item.sourceId,
          item.bookUrl,
          item.expectedLocalFileSha256,
          item.expectedLocalParsedVersion,
        )
        const existingRaw = localStorage.getItem(slotKey)
        if (existingRaw) {
          const existing = JSON.parse(existingRaw) as OfflineProgressItem
          if ((existing.updatedAt || 0) >= (item.updatedAt || 0)) {
            localStorage.removeItem(key)
            return
          }
        }
        const stamp = nextProgressClientStamp(item.sourceId, item.bookUrl)
        const promoted: OfflineProgressItem = {
          ...item,
          eventId: generateProgressEventId(item.updatedAt),
          clientId: stamp.clientId,
          clientSeq: stamp.clientSeq,
        }
        const res = enqueueOfflineProgress(promoted, stamp)
        if (res.persisted) {
          localStorage.removeItem(key)
        }
      } catch {
        // keep exit record for next retry if storage still constrained
      }
    }
    if (locks && typeof locks.request === 'function') {
      let started = false
      try {
        await locks.request(lockName, async () => {
          started = true
          await runPromote()
        })
      } catch {
        if (!started) await runPromote()
      }
    } else {
      await runPromote()
    }
  }
}

function readRawLegacyArray(): OfflineProgressItem[] {
  try {
    const raw = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as OfflineProgressItem[]).filter(
      (item) => item && typeof item.sourceId === 'string' && typeof item.bookUrl === 'string',
    )
  } catch {
    return []
  }
}

function readUnmigratedLegacyQueue(): OfflineProgressItem[] {
  return readRawLegacyArray().map((item, idx) => ({
    ...item,
    eventId: typeof item.eventId === 'string' && item.eventId.length > 0
      ? item.eventId
      : `legacy-${idx}-${item.updatedAt || 0}`,
  }))
}

function readOfflineProgressQueue(): OfflineProgressItem[] {
  const itemsById = new Map<string, OfflineProgressItem>()
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (!key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX) && !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as OfflineProgressItem
        if (!parsed || typeof parsed.sourceId !== 'string' || typeof parsed.bookUrl !== 'string') continue
        const id = typeof parsed.eventId === 'string' && parsed.eventId.length > 0
          ? parsed.eventId
          : key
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

type SupersedeCutoff = {
  maxSeqByClientId: Map<string, number>
  pruneLegacy: boolean
  supersededEventIds?: Set<string>
}

function shouldSupersedeExistingItem(
  existing: OfflineProgressItem,
  targetSourceId: string,
  targetBookUrl: string,
  normSha: string,
  normParsed: string,
  cutoff?: SupersedeCutoff,
): boolean {
  if (existing.sourceId !== targetSourceId || existing.bookUrl !== targetBookUrl) return false
  const itemSha = existing.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const itemParsed = existing.expectedLocalParsedVersion?.trim() || ''
  const sameVersion = itemSha === normSha && itemParsed === normParsed
  const legacyLocalVersion = isLocalBookRef(existing) && (normSha !== '' || normParsed !== '') && (itemSha === '' || itemParsed === '')
  if (!sameVersion && !legacyLocalVersion) return false
  if (!cutoff) return true
  if (existing.eventId && cutoff.supersededEventIds?.has(existing.eventId)) {
    return true
  }
  const existingClientId = existing.clientId?.trim() || ''
  const existingSeq = existing.clientSeq
  if (!existingClientId || existingSeq == null) {
    return cutoff.pruneLegacy
  }
  const clientWatermark = cutoff.maxSeqByClientId.get(existingClientId)
  if (clientWatermark !== undefined) {
    return existingSeq <= clientWatermark
  }
  return false
}

function makeCutoffFromStamp(stamp?: ProgressClientStamp, supersededEventIds?: Iterable<string>): SupersedeCutoff | undefined {
  if (!stamp && !supersededEventIds) return undefined
  const map = new Map<string, number>()
  if (stamp) {
    map.set(stamp.clientId, stamp.clientSeq)
    if (stamp.extraWatermarks) {
      for (const wm of stamp.extraWatermarks) {
        if (wm.clientId && wm.clientSeq > 0) {
          const prev = map.get(wm.clientId) ?? 0
          if (wm.clientSeq > prev) map.set(wm.clientId, wm.clientSeq)
        }
      }
    }
  }
  const idSet = supersededEventIds ? new Set(supersededEventIds) : undefined
  return { maxSeqByClientId: map, pruneLegacy: true, supersededEventIds: idSet }
}

/** 仅按原始项过滤旧数组，绝不为保留项注入额外字段导致配额紧张时序列化变大。 */
function removeLegacyQueueMatching(predicate: (item: OfflineProgressItem) => boolean): void {
  const rawItems = readRawLegacyArray()
  if (rawItems.length === 0) return
  const remaining: OfflineProgressItem[] = []
  let removedAny = false
  for (let idx = 0; idx < rawItems.length; idx++) {
    const raw = rawItems[idx]
    const withVirtualId: OfflineProgressItem = {
      ...raw,
      eventId: typeof raw.eventId === 'string' && raw.eventId.length > 0
        ? raw.eventId
        : `legacy-${idx}-${raw.updatedAt || 0}`,
    }
    if (predicate(withVirtualId)) {
      removedAny = true
    } else {
      remaining.push(raw)
    }
  }
  if (!removedAny) return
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

export function getOfflineProgressById(eventId?: string): OfflineProgressItem | null {
  if (!eventId) return null
  try {
    const direct = localStorage.getItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
    if (direct) {
      const parsed = JSON.parse(direct) as OfflineProgressItem
      if (parsed && typeof parsed.sourceId === 'string' && typeof parsed.bookUrl === 'string') {
        return { ...parsed, eventId }
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as OfflineProgressItem
        if (parsed?.eventId === eventId) return parsed
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return readUnmigratedLegacyQueue().find((item) => item.eventId === eventId) ?? null
}

export function isOfflineProgressPending(eventId?: string): boolean {
  return getOfflineProgressById(eventId) !== null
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
    {
      maxSeqByClientId: confirmed.maxSeqByClientId,
      pruneLegacy: confirmed.pruneLegacy,
      supersededEventIds: confirmed.supersededEventIds,
    },
  )
}

/**
 * 单键原子落盘离线进度事件：
 * 1. 每本书的每个 `(sha, parsedVersion)` 使用独立固定槽位键 `legado_offline_progress_slot:<book>:<ver>`：
 *    - 跨标签页写不同书互不干扰；
 *    - `localStorage.setItem(slotKey, newJson)` 原地原子替换，配额不足抛出 `QuotaExceededError` 时
 *      槽位内原有进度纹丝不动，无需危险的先删后写回滚，彻底杜绝新旧两笔进度双丢。
 * 2. 在登记锁内收集当前已存在的同书同版本/历史旧事件 `supersededEventIds` 返回给调用方：
 *    - 覆盖持久↔临时客户端切换及刷新页面后的跨会话淘汰关系；
 *    - 新事件确认落盘成功后，再清理任何残留的旧键（旧 `item:` 键或旧数组对应项）。
 */
export function enqueueOfflineProgress(
  progress: OfflineProgressItem,
  stamp?: ProgressClientStamp,
): { eventId: string; persisted: boolean; supersededEventIds: string[] } {
  const eventId = progress.eventId || generateProgressEventId()
  const entry: OfflineProgressItem = { ...progress, eventId }
  const normSha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = entry.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(entry.sourceId, entry.bookUrl, normSha, normParsed)

  // 在短期登记锁内快照此刻同书同版本/历史遗留的全部旧事件 ID（绝不包含未来同毫秒创建的新事件）
  const supersededEventIds: string[] = []
  try {
    const existing = readOfflineProgressQueue()
    for (const item of existing) {
      if (item.eventId && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
        supersededEventIds.push(item.eventId)
      }
    }
  } catch {
    // ignore
  }

  const cutoff = makeCutoffFromStamp(
    stamp ?? (entry.clientId && entry.clientSeq ? { clientId: entry.clientId, clientSeq: entry.clientSeq } : undefined),
    supersededEventIds,
  )

  try {
    // 原地原子替换同书同版本槽位：成功则直接覆盖旧进度；配额不足抛错时原槽位内容完整保留！
    localStorage.setItem(slotKey, JSON.stringify(entry))
  } catch {
    return { eventId, persisted: false, supersededEventIds }
  }

  // 新槽位已安全落盘：清理旧版本迁移键（`item:` / 旧数组 / 本地书无版本遗留槽位）
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (!key || key === slotKey) continue
      if (!key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX) && !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          localStorage.removeItem(key)
        }
      } catch {
        // ignore
      }
    }
    removeLegacyQueueMatching((item) =>
      item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff),
    )
  } catch {
    // ignore
  }

  return { eventId, persisted: true, supersededEventIds }
}

/**
 * 在线保存成功或确认版本失效后调用：
 * 按单调客户端序号水位与登记时捕获的 `supersededEventIds` 清理并抑制同书更早的旧离线事件，
 * 完整覆盖持久↔临时客户端切换及配额不足场景，同时保留同毫秒产生的更新事件。
 */
export function pruneOfflineProgressBefore(
  sourceId: string,
  bookUrl: string,
  stamp: ProgressClientStamp,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
  supersededEventIds?: Iterable<string>,
): void {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const bookKey = progressBookKey(sourceId, bookUrl)
  const cutoff = makeCutoffFromStamp(stamp, supersededEventIds)!
  const prev = lastConfirmedProgressByBook.get(bookKey)
  if (!prev || prev.sha !== normSha || prev.parsed !== normParsed) {
    lastConfirmedProgressByBook.set(bookKey, {
      sha: normSha,
      parsed: normParsed,
      pruneLegacy: true,
      maxSeqByClientId: new Map(cutoff.maxSeqByClientId),
      supersededEventIds: new Set(cutoff.supersededEventIds ?? []),
    })
  } else {
    prev.pruneLegacy = true
    for (const [cid, seq] of cutoff.maxSeqByClientId.entries()) {
      const existing = prev.maxSeqByClientId.get(cid) ?? 0
      if (seq > existing) prev.maxSeqByClientId.set(cid, seq)
    }
    if (cutoff.supersededEventIds) {
      for (const id of cutoff.supersededEventIds) prev.supersededEventIds.add(id)
    }
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (!key) continue
      if (!key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX) && !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff)) {
          localStorage.removeItem(key)
        }
      } catch {
        // ignore
      }
    }
    removeLegacyQueueMatching((item) =>
      shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff),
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
      const slotKey = progressSlotKey(sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion)
      const slotRaw = localStorage.getItem(slotKey)
      if (slotRaw) {
        try {
          const parsed = JSON.parse(slotRaw) as OfflineProgressItem
          if (parsed?.eventId === eventId) localStorage.removeItem(slotKey)
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    removeLegacyQueueMatching((item) => item.eventId === eventId)
    return
  }
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (!key) continue
      if (!key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX) && !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed)) {
          localStorage.removeItem(key)
        }
      } catch {
        // ignore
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
    await promoteOrphanedExitProgress()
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
