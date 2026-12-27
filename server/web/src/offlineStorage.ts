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
const storageFallbackQueues = new Map<string, Promise<void>>()
const networkFallbackQueues = new Map<string, Promise<void>>()
const activeRegistrationsByBook = new Map<string, Set<Promise<unknown>>>()
let legacyQueueFallbackChain: Promise<void> = Promise.resolve()
let activeFlushPromise: Promise<number> | null = null
let flushRequestedAgain = false

const MAX_TRACKED_SUPERSEDED_IDS = 64

async function acquireLockWithFallback<T>(
  lockName: string,
  fallbackQueues: Map<string, Promise<void>>,
  fallbackKey: string,
  task: () => T | Promise<T>,
): Promise<T> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { locks?: { request?: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }).locks
    : undefined
  if (locks && typeof locks.request === 'function') {
    let taskStarted = false
    try {
      return await locks.request(lockName, async () => {
        taskStarted = true
        return await task()
      })
    } catch (lockErr) {
      if (taskStarted) throw lockErr
    }
  }
  const previous = fallbackQueues.get(fallbackKey) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(() => task())
  const marker = operation.then(() => undefined, () => undefined)
  fallbackQueues.set(fallbackKey, marker)
  try {
    return await operation
  } finally {
    if (fallbackQueues.get(fallbackKey) === marker) fallbackQueues.delete(fallbackKey)
  }
}

/**
 * 按书籍外层网络互斥锁（锁序第 1 层：`legado-progress:<book>`）。
 * 统一协调在线 PUT、离线补发与孤立退出记录提升，严格位于 `withBookStorageLock` 之外。
 */
export function withBookNetworkLock<T>(
  sourceId: string,
  bookUrl: string,
  task: () => T | Promise<T>,
): Promise<T> {
  const queueKey = `${sourceId}\u0000${bookUrl}`
  return acquireLockWithFallback(`legado-progress:${queueKey}`, networkFallbackQueues, queueKey, task)
}

/**
 * 按书籍短时存储互斥锁（锁序第 2 层：`legado-progress-reg:<book>`，仅包裹同步存储读改写，绝不跨网络 I/O）。
 */
export function withBookStorageLock<T>(
  sourceId: string,
  bookUrl: string,
  task: () => T | Promise<T>,
): Promise<T> {
  const queueKey = `${sourceId}\u0000${bookUrl}`
  return acquireLockWithFallback(`legado-progress-reg:${queueKey}`, storageFallbackQueues, queueKey, task)
}

/**
 * 共享历史旧数组 `legado_offline_progress_queue` 全局互斥锁（锁序第 3 层，最内层，仅当旧数组实际存在时才获取）。
 * 防止不同书籍并发修改共享旧数组时互相覆盖删除结果。
 */
async function withLegacyQueueLock<T>(task: () => T | Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { locks?: { request?: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }).locks
    : undefined
  if (locks && typeof locks.request === 'function') {
    let taskStarted = false
    try {
      return await locks.request('legado-progress-legacy-queue', async () => {
        taskStarted = true
        return await task()
      })
    } catch (lockErr) {
      if (taskStarted) throw lockErr
    }
  }
  const previous = legacyQueueFallbackChain
  const operation = previous.catch(() => undefined).then(() => task())
  legacyQueueFallbackChain = operation.then(() => undefined, () => undefined)
  return operation
}

/** 登记当前标签页正在进行中的本书登记 Promise，供开书前等待其落盘。 */
export function trackBookRegistration<T>(sourceId: string, bookUrl: string, promise: Promise<T>): Promise<T> {
  const key = `${sourceId}\u0000${bookUrl}`
  let set = activeRegistrationsByBook.get(key)
  if (!set) {
    set = new Set()
    activeRegistrationsByBook.set(key, set)
  }
  const tracked = promise.then(() => undefined, () => undefined)
  set.add(tracked)
  void tracked.finally(() => {
    const current = activeRegistrationsByBook.get(key)
    if (!current) return
    current.delete(tracked)
    if (current.size === 0) activeRegistrationsByBook.delete(key)
  })
  return promise
}

export async function waitForBookRegistrations(sourceId: string, bookUrl: string): Promise<void> {
  const key = `${sourceId}\u0000${bookUrl}`
  while (true) {
    const set = activeRegistrationsByBook.get(key)
    if (!set || set.size === 0) return
    await Promise.all(Array.from(set))
  }
}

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
  originExitId?: string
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

function progressExitEventKey(exitId: string): string {
  return `${OFFLINE_PROGRESS_EXIT_PREFIX}${exitId}`
}

/** 枚举本书可能存在的全部确定性主槽位键（最多 4 个 O(1) 键，彻底避免全量 `localStorage.key()` 扫描）。 */
function deterministicBookSlotKeys(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
): string[] {
  const keys = new Set<string>()
  keys.add(progressSlotKey(sourceId, bookUrl, normSha, normParsed))
  if (isLocalBookRef({ sourceId, bookUrl }) && (normSha !== '' || normParsed !== '')) {
    keys.add(progressSlotKey(sourceId, bookUrl, '', ''))
    if (normSha !== '') keys.add(progressSlotKey(sourceId, bookUrl, normSha, ''))
    if (normParsed !== '') keys.add(progressSlotKey(sourceId, bookUrl, '', normParsed))
  }
  return Array.from(keys)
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
  /** 记录写入退出记录瞬间主槽位中的 eventId，用于同毫秒内精确判定退出记录晚于该主槽位事件。 */
  observedSlotEventId?: string | null
  /** 记录写入退出记录瞬间同书同版本已存在的其他 exitId 列表，仅允许清理已证明更早的前驱退出记录。 */
  observedExitIds?: string[]
  /** 标记登记阶段已结束但主槽位因配额未能写入，允许本页后续 flush/重连直接恢复该退出记录。 */
  registrationSettled?: boolean
  item: OfflineProgressItem
}

export type SyncExitWriteResult = {
  exitId: string | null
  observedExitIds: string[]
}

/**
 * 页面退出（pagehide/visibilitychange）同步兜底记录：
 * - 每条退出记录使用独立按事件键 `legado_offline_progress_exit:<exitId>`，彻底消除跨标签页互相覆盖与较早登记误删较晚退出记录；
 * - 同步捕获此刻同书同版本已存在的 `observedSlotEventId` 与 `observedExitIds`，严格建立操作先后偏序。
 */
export function writeSyncExitProgress(progress: OfflineProgressItem): SyncExitWriteResult {
  const exitId = generateProgressEventId()
  const normSha = progress.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = progress.expectedLocalParsedVersion?.trim() || ''
  let observedSlotEventId: string | null = null
  const observedExitIds: string[] = []
  try {
    const slotKey = progressSlotKey(progress.sourceId, progress.bookUrl, normSha, normParsed)
    const slotRaw = localStorage.getItem(slotKey)
    if (slotRaw) {
      const slotParsed = JSON.parse(slotRaw) as OfflineProgressItem
      if (typeof slotParsed?.eventId === 'string' && slotParsed.eventId.length > 0) {
        observedSlotEventId = slotParsed.eventId
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (
          parsed?.exitId &&
          parsed.item &&
          shouldSupersedeExistingItem(parsed.item, progress.sourceId, progress.bookUrl, normSha, normParsed)
        ) {
          observedExitIds.push(parsed.exitId)
        }
      } catch {
        // ignore corrupted exit record
      }
    }
  } catch {
    // ignore
  }
  const payload: StoredExitProgress = {
    exitId,
    originTabId: currentTabId,
    createdAt: Date.now(),
    observedSlotEventId,
    observedExitIds,
    registrationSettled: false,
    item: progress,
  }
  try {
    localStorage.setItem(progressExitEventKey(exitId), JSON.stringify(payload))
    return { exitId, observedExitIds }
  } catch {
    return { exitId: null, observedExitIds }
  }
}

/** 仅应在持有 `withBookStorageLock` 时调用，按独立 exitId 键精确清理。 */
export function clearSyncExitProgressLocked(exitId?: string | null): void {
  if (!exitId) return
  try {
    localStorage.removeItem(progressExitEventKey(exitId))
  } catch {
    // ignore
  }
}

export function clearSyncExitProgress(
  sourceId: string,
  bookUrl: string,
  exitId?: string | null,
): Promise<void> {
  if (!exitId) return Promise.resolve()
  return withBookStorageLock(sourceId, bookUrl, () => {
    clearSyncExitProgressLocked(exitId)
  })
}

function markExitRecordSettledLocked(exitId?: string | null): void {
  if (!exitId) return
  const key = progressExitEventKey(exitId)
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return
    const parsed = JSON.parse(raw) as StoredExitProgress
    if (parsed?.exitId === exitId && !parsed.registrationSettled) {
      localStorage.setItem(key, JSON.stringify({ ...parsed, registrationSettled: true }))
    }
  } catch {
    // ignore
  }
}

function isExitRecordSupersededInMemory(item: OfflineProgressItem, exitId: string): boolean {
  const confirmed = lastConfirmedProgressByBook.get(progressBookKey(item.sourceId, item.bookUrl))
  if (!confirmed) return false
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const sameVersion = normSha === confirmed.sha && normParsed === confirmed.parsed
  const legacyLocal = isLocalBookRef(item) && (confirmed.sha !== '' || confirmed.parsed !== '') && (normSha === '' || normParsed === '')
  if (!sameVersion && !legacyLocal) return false
  return confirmed.supersededEventIds.has(exitId)
}

/**
 * 批量提升孤立或已定型（配额受限）的 `exit:` 同步记录（整体 O(N) 一次扫描 + 按书 O(1) 槽位写入）：
 * - 按严格锁序 `withBookNetworkLock`（外）→ `withBookStorageLock`（内）执行，彻底避免在新 PUT 在飞期间抢跑分配更高序号；
 * - 提升后的主槽位事件保留原 `exitId` 作为 `eventId` 与 `originExitId`，让正在进行的确认清理总能识别并淘汰已提升旧记录；
 * - 复用 `enqueueOfflineProgressLocked` 清理自身退出键，不再做重复无条件删除。
 */
async function promoteOrphanedExitProgress(filterBook?: { sourceId: string; bookUrl: string }): Promise<void> {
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
        if (filterBook && (parsed.item.sourceId !== filterBook.sourceId || parsed.item.bookUrl !== filterBook.bookUrl)) {
          continue
        }
        if (parsed.originTabId === currentTabId && !parsed.registrationSettled) continue
        exitEntries.push({ key, record: parsed })
      } catch {
        // ignore corrupted exit record
      }
    }
  } catch {
    return
  }
  if (exitEntries.length === 0) return
  // 按创建时间升序提升，确保同一本书有多条退出记录时较新的覆盖较旧的
  exitEntries.sort((a, b) => (a.record.createdAt || 0) - (b.record.createdAt || 0))
  for (const { key, record } of exitEntries) {
    const { item } = record
    await withBookNetworkLock(item.sourceId, item.bookUrl, async () => {
      await withBookStorageLock(item.sourceId, item.bookUrl, async () => {
        try {
          const latestExitRaw = localStorage.getItem(key)
          if (!latestExitRaw) return
          const latestRecord = JSON.parse(latestExitRaw) as StoredExitProgress
          if (!latestRecord || latestRecord.exitId !== record.exitId) return
          if (latestRecord.originTabId === currentTabId && !latestRecord.registrationSettled) return
          if (isExitRecordSupersededInMemory(item, latestRecord.exitId)) {
            localStorage.removeItem(key)
            return
          }
          const slotKey = progressSlotKey(
            item.sourceId,
            item.bookUrl,
            item.expectedLocalFileSha256,
            item.expectedLocalParsedVersion,
          )
          const existingRaw = localStorage.getItem(slotKey)
          if (existingRaw) {
            const existing = JSON.parse(existingRaw) as OfflineProgressItem
            const exitStrictlyAfterSlot =
              (latestRecord.observedSlotEventId != null && existing.eventId === latestRecord.observedSlotEventId) ||
              (existing.originExitId != null && (latestRecord.observedExitIds?.includes(existing.originExitId) ?? false))
            if (!exitStrictlyAfterSlot && (existing.updatedAt || 0) >= (item.updatedAt || 0)) {
              localStorage.removeItem(key)
              return
            }
          }
          const stamp = nextProgressClientStamp(item.sourceId, item.bookUrl)
          // 保留原 exitId 作为 eventId 与 originExitId，确保任何并发确认都能追踪到已提升的旧退出记录
          const promoted: OfflineProgressItem = {
            ...item,
            eventId: latestRecord.exitId,
            originExitId: latestRecord.exitId,
            clientId: stamp.clientId,
            clientSeq: stamp.clientSeq,
          }
          await enqueueOfflineProgressLocked(
            promoted,
            stamp,
            latestRecord.exitId,
            latestRecord.observedExitIds,
          )
        } catch {
          // keep exit record for next retry if storage still constrained
        }
      })
    })
  }
}

function stableLegacyHash(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

/** 为历史旧数组无 eventId 记录生成基于稳定内容与书籍身份的确定性 ID（绝不依赖会漂移的数组下标）。 */
function stableLegacyEventId(item: OfflineProgressItem): string {
  if (typeof item.eventId === 'string' && item.eventId.length > 0) return item.eventId
  const fingerprint = [
    item.sourceId,
    item.bookUrl,
    item.chapterUrl || '',
    String(item.chapterIndex ?? 0),
    String(item.scrollPosition ?? 0),
    String(item.positionMs ?? ''),
    String(item.updatedAt ?? 0),
    item.expectedLocalFileSha256?.trim().toLowerCase() || '',
    item.expectedLocalParsedVersion?.trim() || '',
  ].join('\u0000')
  return `legacy:${stableLegacyHash(fingerprint)}`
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
  return readRawLegacyArray().map((item) => ({
    ...item,
    eventId: stableLegacyEventId(item),
  }))
}

function readOfflineProgressQueue(filterBook?: { sourceId: string; bookUrl: string }): OfflineProgressItem[] {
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
        if (filterBook && (parsed.sourceId !== filterBook.sourceId || parsed.bookUrl !== filterBook.bookUrl)) continue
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
    if (filterBook && (legacy.sourceId !== filterBook.sourceId || legacy.bookUrl !== filterBook.bookUrl)) continue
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
  if (existing.originExitId && cutoff.supersededEventIds?.has(existing.originExitId)) {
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

/**
 * 在全局旧数组互斥锁（最内层，仅当旧数组键实际存在时才获取）下过滤旧数组，
 * 彻底防止不同书籍并发修改共享旧数组时互相覆盖删除结果。
 */
async function removeLegacyQueueMatching(predicate: (item: OfflineProgressItem) => boolean): Promise<void> {
  let hasLegacy = false
  try {
    hasLegacy = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null
  } catch {
    return
  }
  if (!hasLegacy) return
  await withLegacyQueueLock(() => {
    const rawItems = readRawLegacyArray()
    if (rawItems.length === 0) return
    const remaining: OfflineProgressItem[] = []
    let removedAny = false
    for (const raw of rawItems) {
      const withStableId: OfflineProgressItem = {
        ...raw,
        eventId: stableLegacyEventId(raw),
      }
      if (predicate(withStableId)) {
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
  })
}

export type OfflineProgressLookupHint = {
  sourceId: string
  bookUrl: string
  expectedLocalFileSha256?: string
  expectedLocalParsedVersion?: string
}

/** O(1) 优先按 `(book, version)` 主槽位键直接读取事件，仅旧格式回退兼容查找，消除补发时的 O(N^2) 遍历。 */
export function getOfflineProgressById(
  eventId?: string,
  hint?: OfflineProgressLookupHint,
): OfflineProgressItem | null {
  if (!eventId) return null
  try {
    if (hint) {
      const slotKey = progressSlotKey(
        hint.sourceId,
        hint.bookUrl,
        hint.expectedLocalFileSha256,
        hint.expectedLocalParsedVersion,
      )
      const slotRaw = localStorage.getItem(slotKey)
      if (slotRaw) {
        const parsed = JSON.parse(slotRaw) as OfflineProgressItem
        if (parsed?.eventId === eventId) return parsed
      }
      const direct = localStorage.getItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
      if (direct) {
        const parsed = JSON.parse(direct) as OfflineProgressItem
        if (parsed && parsed.sourceId === hint.sourceId && parsed.bookUrl === hint.bookUrl) {
          return { ...parsed, eventId }
        }
      }
      if (eventId.startsWith('legacy:') || localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
        return readUnmigratedLegacyQueue().find(
          (item) => item.eventId === eventId && item.sourceId === hint.sourceId && item.bookUrl === hint.bookUrl,
        ) ?? null
      }
      return null
    }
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

export function isOfflineProgressPending(eventId?: string, hint?: OfflineProgressLookupHint): boolean {
  return getOfflineProgressById(eventId, hint) !== null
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
 * 在已持有 `withBookStorageLock` 内部执行单键原子落盘（全路径 O(1) 确定性槽位访问，零全量 `localStorage.key()` 扫描）：
 * 1. 仅快照本书确定性主槽位与调用方在操作瞬间明确观察到的前驱 `observedExitIds`（绝不误删较晚写入的其他标签页退出记录）；
 * 2. 原地原子写入主槽位 `slotKey`：
 *    - 若因自身 `ownExitId` 占用配额导致 `slotKey` 写入失败，备份并临时移除自身 `exit:<ownExitId>` 后重试；
 *    - 若重试仍失败，立即恢复自身 `exit:<ownExitId>` 并标记 `registrationSettled = true`。
 */
export async function enqueueOfflineProgressLocked(
  progress: OfflineProgressItem,
  stamp?: ProgressClientStamp,
  ownExitId?: string | null,
  observedExitIds?: readonly string[],
): Promise<{ eventId: string; persisted: boolean; exitRetained: boolean; supersededEventIds: string[] }> {
  const eventId = progress.eventId || generateProgressEventId()
  const entry: OfflineProgressItem = { ...progress, eventId }
  const normSha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = entry.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const bookSlotKeys = deterministicBookSlotKeys(entry.sourceId, entry.bookUrl, normSha, normParsed)

  // O(1) 快照本书确定性主槽位 + 旧数组匹配项 + 操作当下明确观察到的前驱 exitId（绝不触碰操作之后才出现的退出记录）
  const supersededSet = new Set<string>()
  try {
    for (const k of bookSlotKeys) {
      const raw = localStorage.getItem(k)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item?.eventId && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
          supersededSet.add(item.eventId)
          if (item.originExitId) supersededSet.add(item.originExitId)
        }
      } catch {
        // ignore
      }
    }
    if (localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
      for (const legacy of readUnmigratedLegacyQueue()) {
        if (legacy.eventId && legacy.eventId !== eventId && shouldSupersedeExistingItem(legacy, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
          supersededSet.add(legacy.eventId)
        }
      }
    }
    if (observedExitIds) {
      for (const id of observedExitIds) {
        if (id && id !== ownExitId && id !== eventId) supersededSet.add(id)
      }
    }
  } catch {
    // ignore
  }
  const supersededEventIds = Array.from(supersededSet)

  const cutoff = makeCutoffFromStamp(
    stamp ?? (entry.clientId && entry.clientSeq ? { clientId: entry.clientId, clientSeq: entry.clientSeq } : undefined),
    supersededEventIds,
  )

  const serialized = JSON.stringify(entry)
  let persisted = false
  let exitRetained = false
  try {
    localStorage.setItem(slotKey, serialized)
    persisted = true
  } catch {
    if (ownExitId) {
      const ownExitKey = progressExitEventKey(ownExitId)
      let ownExitBackup: string | null = null
      try {
        const raw = localStorage.getItem(ownExitKey)
        if (raw !== null) {
          ownExitBackup = raw
          localStorage.removeItem(ownExitKey)
        }
        localStorage.setItem(slotKey, serialized)
        persisted = true
      } catch {
        if (ownExitBackup !== null) {
          try {
            localStorage.setItem(ownExitKey, ownExitBackup)
            markExitRecordSettledLocked(ownExitId)
            exitRetained = true
          } catch {
            // ignore restore error
          }
        }
      }
    }
  }

  if (!persisted) {
    return { eventId, persisted: false, exitRetained, supersededEventIds }
  }

  // 主槽位已安全落盘：仅清理自身 exit:<ownExitId>、已证明更早的前驱 exit:<id>、本书无版本遗留槽位与旧数组匹配项
  try {
    if (ownExitId) {
      localStorage.removeItem(progressExitEventKey(ownExitId))
    }
    if (observedExitIds) {
      for (const prevExitId of observedExitIds) {
        if (prevExitId && prevExitId !== ownExitId) {
          localStorage.removeItem(progressExitEventKey(prevExitId))
        }
      }
    }
    for (const k of bookSlotKeys) {
      if (k === slotKey) continue
      const raw = localStorage.getItem(k)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          localStorage.removeItem(k)
        }
      } catch {
        // ignore
      }
    }
    await removeLegacyQueueMatching((item) =>
      item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff),
    )
  } catch {
    // ignore
  }

  return { eventId, persisted: true, exitRetained: false, supersededEventIds }
}

export function enqueueOfflineProgress(
  progress: OfflineProgressItem,
  stamp?: ProgressClientStamp,
  ownExitId?: string | null,
  observedExitIds?: readonly string[],
): Promise<{ eventId: string; persisted: boolean; exitRetained: boolean; supersededEventIds: string[] }> {
  return withBookStorageLock(progress.sourceId, progress.bookUrl, () =>
    enqueueOfflineProgressLocked(progress, stamp, ownExitId, observedExitIds),
  )
}

function addBoundedSupersededId(target: Set<string>, id: string): void {
  if (!id) return
  if (target.has(id)) {
    target.delete(id)
    target.add(id)
    return
  }
  if (target.size >= MAX_TRACKED_SUPERSEDED_IDS) {
    const oldest = target.values().next().value
    if (oldest !== undefined) target.delete(oldest)
  }
  target.add(id)
}

/**
 * 在线保存成功或确认版本失效后在 `withBookStorageLock` 内原子调用（全路径 O(1)）：
 * - 清理本书确定性槽位（仅当命中被取代事件）、自身及前驱退出记录、旧数组匹配项；
 * - 内存 `supersededEventIds` 仅记录确实存在潜在重放风险的前驱/未清理事件 ID（有界回收，绝不随每次正常在线保存无限增长）。
 */
export function pruneOfflineProgressBefore(
  sourceId: string,
  bookUrl: string,
  stamp: ProgressClientStamp,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
  supersededEventIds?: Iterable<string>,
  ownEventId?: string,
  ownExitId?: string | null,
): Promise<void> {
  return withBookStorageLock(sourceId, bookUrl, async () => {
    const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = expectedLocalParsedVersion?.trim() || ''
    const bookKey = progressBookKey(sourceId, bookUrl)
    const predecessorIds = new Set<string>(supersededEventIds ?? [])
    const matchIds = new Set<string>(predecessorIds)
    if (ownEventId) matchIds.add(ownEventId)
    if (ownExitId) matchIds.add(ownExitId)
    const cutoff = makeCutoffFromStamp(stamp, matchIds)!
    let removalFailed = false

    try {
      for (const exitIdToClean of matchIds) {
        try {
          localStorage.removeItem(progressExitEventKey(exitIdToClean))
        } catch {
          removalFailed = true
        }
      }
      if (ownEventId) {
        try {
          localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${ownEventId}`)
        } catch {
          removalFailed = true
        }
      }
      for (const k of deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)) {
        const raw = localStorage.getItem(k)
        if (!raw) continue
        try {
          const item = JSON.parse(raw) as OfflineProgressItem
          if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff)) {
            try {
              localStorage.removeItem(k)
            } catch {
              removalFailed = true
            }
          }
        } catch {
          // ignore
        }
      }
      await removeLegacyQueueMatching((item) =>
        shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff),
      )
    } catch {
      removalFailed = true
    }

    const prev = lastConfirmedProgressByBook.get(bookKey)
    if (!prev || prev.sha !== normSha || prev.parsed !== normParsed) {
      const trackedIds = new Set<string>()
      for (const id of predecessorIds) addBoundedSupersededId(trackedIds, id)
      if (removalFailed) {
        if (ownEventId) addBoundedSupersededId(trackedIds, ownEventId)
        if (ownExitId) addBoundedSupersededId(trackedIds, ownExitId)
      }
      lastConfirmedProgressByBook.set(bookKey, {
        sha: normSha,
        parsed: normParsed,
        pruneLegacy: true,
        maxSeqByClientId: new Map(cutoff.maxSeqByClientId),
        supersededEventIds: trackedIds,
      })
    } else {
      prev.pruneLegacy = true
      for (const [cid, seq] of cutoff.maxSeqByClientId.entries()) {
        const existing = prev.maxSeqByClientId.get(cid) ?? 0
        if (seq > existing) prev.maxSeqByClientId.set(cid, seq)
      }
      for (const id of predecessorIds) addBoundedSupersededId(prev.supersededEventIds, id)
      if (removalFailed) {
        if (ownEventId) addBoundedSupersededId(prev.supersededEventIds, ownEventId)
        if (ownExitId) addBoundedSupersededId(prev.supersededEventIds, ownExitId)
      }
    }
  })
}

export function removeOfflineProgress(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  eventId?: string,
  expectedLocalParsedVersion?: string,
): Promise<void> {
  return withBookStorageLock(sourceId, bookUrl, async () => {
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
      await removeLegacyQueueMatching((item) =>
        item.eventId === eventId && item.sourceId === sourceId && item.bookUrl === bookUrl,
      )
      return
    }
    const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = expectedLocalParsedVersion?.trim() || ''
    try {
      for (const k of deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)) {
        const raw = localStorage.getItem(k)
        if (!raw) continue
        try {
          const item = JSON.parse(raw) as OfflineProgressItem
          if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed)) {
            localStorage.removeItem(k)
          }
        } catch {
          // ignore
        }
      }
      await removeLegacyQueueMatching((item) => shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed))
    } catch {
      // ignore
    }
  })
}

/**
 * 查询某本书当前仍未成功同步的同版本本地待发进度（开书补发失败时的兜底恢复源），
 * 防止补发遇到 503/断网后开书读回旧服务端进度并在正文初始化时覆盖待同步进度。
 */
export function getPendingLocalProgressForBook(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): OfflineProgressItem | null {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const matchesExactVersion = (item: OfflineProgressItem): boolean => {
    if (item.sourceId !== sourceId || item.bookUrl !== bookUrl) return false
    const itemSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const itemParsed = item.expectedLocalParsedVersion?.trim() || ''
    return itemSha === normSha && itemParsed === normParsed
  }
  const candidates: OfflineProgressItem[] = []
  try {
    const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
    const slotRaw = localStorage.getItem(slotKey)
    if (slotRaw) {
      const parsed = JSON.parse(slotRaw) as OfflineProgressItem
      if (parsed && matchesExactVersion(parsed) && !isOfflineProgressSupersededInMemory(parsed)) {
        candidates.push(parsed)
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (parsed?.item && matchesExactVersion(parsed.item) && !isExitRecordSupersededInMemory(parsed.item, parsed.exitId)) {
          candidates.push(parsed.item)
        }
      } catch {
        // ignore
      }
    }
    if (localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
      for (const legacy of readUnmigratedLegacyQueue()) {
        if (matchesExactVersion(legacy) && !isOfflineProgressSupersededInMemory(legacy)) {
          candidates.push(legacy)
        }
      }
    }
  } catch {
    // ignore
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return candidates[0]
}

async function runFlushOfflineProgressOnce(
  sendProgressApi: (item: OfflineProgressItem) => Promise<any>,
  filterBook?: { sourceId: string; bookUrl: string },
): Promise<number> {
  try {
    if (filterBook) {
      await waitForBookRegistrations(filterBook.sourceId, filterBook.bookUrl)
    }
    await promoteOrphanedExitProgress(filterBook)
    const snapshot = readOfflineProgressQueue(filterBook)
    if (!snapshot.length) return 0

    let flushedCount = 0
    for (const item of snapshot) {
      const hint: OfflineProgressLookupHint = {
        sourceId: item.sourceId,
        bookUrl: item.bookUrl,
        expectedLocalFileSha256: item.expectedLocalFileSha256,
        expectedLocalParsedVersion: item.expectedLocalParsedVersion,
      }
      if (item.eventId && !isOfflineProgressPending(item.eventId, hint)) {
        continue
      }
      if (isOfflineProgressSupersededInMemory(item)) {
        await removeOfflineProgress(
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
        await removeOfflineProgress(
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
          await removeOfflineProgress(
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

/** 针对单本书立即提升并补发待同步/退出记录（供打开书籍读取服务端进度前协调顺序，避免被其他书籍阻塞）。 */
export function flushOfflineProgressForBook(
  sourceId: string,
  bookUrl: string,
  sendProgressApi: (item: OfflineProgressItem) => Promise<any>,
): Promise<number> {
  return runFlushOfflineProgressOnce(sendProgressApi, { sourceId, bookUrl })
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
