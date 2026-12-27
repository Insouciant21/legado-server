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
const OFFLINE_PROGRESS_EXIT_HEAD_PREFIX = 'legado_pe_h:'
/** 固定 18 字符宽度空闲哨兵（与 18 字符 exitId 等长），确保从空闲哨兵切回真实 exitId 时零字节增量、绝不触发配额溢出。 */
const EXIT_HEAD_IDLE_SENTINEL = '000000000-00000000'
const PROGRESS_CLIENT_ID_KEY = 'legado_progress_client_id'
const PROGRESS_CLIENT_SEQ_PREFIX = 'legado_progress_client_seq:'
const LRU_EVICT_KEY = 'legado_lru_evict_enabled'

const currentTabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const ephemeralClientId = `web-eph-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const ephemeralSeqByBook = new Map<string, number>()
/** 缓存本页已观测到的持久客户端 ID、各书最大序号及冷启动读取到的历史持久客户端水位，确保存储临时不可读时仍能携带完整水位。 */
let lastKnownPersistedClientId = ''
const lastKnownPersistedSeqByBook = new Map<string, number>()
const observedExternalSeqByBook = new Map<string, Map<string, number>>()

type ConfirmedBookWatermark = {
  sha: string
  parsed: string
  pruneLegacy: boolean
  maxSeqByClientId: Map<string, number>
  /** 已成功删除但保留短期防护的有界前驱集合（上限 MAX_TRACKED_SUPERSEDED_IDS）。 */
  supersededEventIds: Set<string>
  /** 因清理阶段权限/配额中断尚未实际从磁盘删除的前驱集合（无截断，实际删除后逐条回收）。 */
  pendingRemovalIds: Set<string>
  confirmedStartAt: number
  confirmedExitId?: string | null
  confirmedEventId?: string | null
  /** 最近一次确认保存使用的客户端标识，用于区分同客户端增量与跨客户端未观测旧槽位。 */
  confirmedClientId?: string | null
  /** 最近一次确认保存发起时是否成功快照了旧版按书退出键。 */
  legacyExitSnapshotSucceeded: boolean
  /** 最近一次确认保存在登记/清理阶段是否存在存储不可读或使用临时客户端（导致磁盘旧槽位/水位未被观测）。 */
  unobservedDiskWatermarkPossible: boolean
}

const lastConfirmedProgressByBook = new Map<string, ConfirmedBookWatermark>()
type InMemoryUnpersistedEntry = {
  item: OfflineProgressItem
  stamp?: ProgressClientStamp
  /** 预构建的只读水位对象，避免 `isItemSupersededByInMemoryEntry` 每次检查重复遍历 `extraWatermarks`。 */
  cutoff?: SupersedeCutoff
  /** 仅记录仍有外部重放可能的已持久化前驱事件/退出事件 ID（绝不累积纯内存前驱）。 */
  supersededIds: Set<string>
  legacyExitSnapshotSucceeded: boolean
  unobservedDiskWatermarkPossible: boolean
}
/** 当 localStorage 完全不可写（配额耗尽或禁用）时，按 `(book, version)` 槽位键保留同页会话的内存未落盘兜底进度及淘汰集合。 */
const inMemoryUnpersistedByBookVersion = new Map<string, InMemoryUnpersistedEntry>()
const storageFallbackQueues = new Map<string, Promise<void>>()
const networkFallbackQueues = new Map<string, Promise<void>>()
const activeRegistrationsByBook = new Map<string, Set<Promise<unknown>>>()
const activeSavesByBook = new Map<string, Set<Promise<unknown>>>()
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

/** 登记当前标签页正在执行中的整笔保存（包含登记 + 在线 PUT），确保存储不可写时快速重开也会等待在飞 PUT 完成。 */
export function trackBookSave<T>(sourceId: string, bookUrl: string, promise: Promise<T>): Promise<T> {
  const key = `${sourceId}\u0000${bookUrl}`
  let set = activeSavesByBook.get(key)
  if (!set) {
    set = new Set()
    activeSavesByBook.set(key, set)
  }
  const tracked = promise.then(() => undefined, () => undefined)
  set.add(tracked)
  void tracked.finally(() => {
    const current = activeSavesByBook.get(key)
    if (!current) return
    current.delete(tracked)
    if (current.size === 0) activeSavesByBook.delete(key)
  })
  return promise
}

export async function waitForBookSaves(sourceId: string, bookUrl: string): Promise<void> {
  const key = `${sourceId}\u0000${bookUrl}`
  while (true) {
    const set = activeSavesByBook.get(key)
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
  /** 仅运行时标记：来源于已退役的历史独立键 `legado_offline_progress_item:*`，绝不写入存储。 */
  legacyItemFormat?: boolean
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

/** 固定 18 字符宽度事件 ID，确保覆盖 `legado_pe_h:` 头指针时零字节增量、不会因 1 字节波动触发配额异常。 */
function generateProgressEventId(seed?: number): string {
  const ts = Math.max(0, Math.floor(seed ?? Date.now())).toString(36).padStart(9, '0').slice(-9)
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0').slice(0, 8)
  return `${ts}-${rand}`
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

/** 兼容本 PR 早期版本按书维度命名的退出键 `legado_offline_progress_exit:<source>:<book>:<sha>:<parsed>`。 */
function legacyBookExitKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_EXIT_PREFIX}${encodeURIComponent(sourceId)}:${encodeURIComponent(bookUrl)}:${encodeURIComponent(normSha)}:${encodeURIComponent(normParsed)}`
}

function deterministicLegacyExitKeys(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
): string[] {
  const keys = new Set<string>()
  keys.add(legacyBookExitKey(sourceId, bookUrl, normSha, normParsed))
  if (isLocalBookRef({ sourceId, bookUrl }) && (normSha !== '' || normParsed !== '')) {
    keys.add(legacyBookExitKey(sourceId, bookUrl, '', ''))
    if (normSha !== '') keys.add(legacyBookExitKey(sourceId, bookUrl, normSha, ''))
    if (normParsed !== '') keys.add(legacyBookExitKey(sourceId, bookUrl, '', normParsed))
  }
  return Array.from(keys)
}

/** 轻量按书版本退出头指针键（固定短键名 + 单个 exitId 字符串），供 `writeSyncExitProgress` O(1) 链接前驱链。 */
function progressExitHeadKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_EXIT_HEAD_PREFIX}${stableLegacyHash(`${sourceId}\u0000${bookUrl}\u0000${normSha}\u0000${normParsed}`)}`
}

function clearExitHeadIfMatchingLocked(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
  cleanedIds: Set<string>,
): void {
  if (cleanedIds.size === 0) return
  try {
    const headKey = progressExitHeadKey(sourceId, bookUrl, normSha, normParsed)
    const cur = localStorage.getItem(headKey)
    if (cur && cur !== EXIT_HEAD_IDLE_SENTINEL && (cur === '_' || cleanedIds.has(cur))) {
      try {
        // 写入固定 18 字符空闲哨兵而非删除键，确保后续连续正常保存零扫描且扩回 exitId 零字节增量
        localStorage.setItem(headKey, EXIT_HEAD_IDLE_SENTINEL)
      } catch {
        localStorage.removeItem(headKey)
      }
    }
  } catch {
    // ignore
  }
}

function removeExitKeyIfIdMatchesLocked(storageKey: string, expectedExitId: string): boolean {
  try {
    if (storageKey === progressExitEventKey(expectedExitId)) {
      localStorage.removeItem(storageKey)
      return true
    }
    const raw = localStorage.getItem(storageKey)
    if (!raw) return true
    const parsed = JSON.parse(raw) as StoredExitProgress
    if (parsed?.exitId === expectedExitId) {
      localStorage.removeItem(storageKey)
    }
    return true
  } catch {
    return false
  }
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
function observePersistedClientWatermark(item?: OfflineProgressItem | null): void {
  if (!item) return
  const clientId = item.clientId?.trim() || ''
  const clientSeq = item.clientSeq
  if (!clientId || clientSeq == null || !Number.isFinite(clientSeq) || clientSeq <= 0) return
  if (clientId === ephemeralClientId) return
  const bookKey = progressBookKey(item.sourceId, item.bookUrl)
  let perBook = observedExternalSeqByBook.get(bookKey)
  if (!perBook) {
    perBook = new Map<string, number>()
    observedExternalSeqByBook.set(bookKey, perBook)
  }
  const prev = perBook.get(clientId) ?? 0
  if (clientSeq > prev) perBook.set(clientId, clientSeq)
}

function matchesExactBookVersion(
  item: OfflineProgressItem,
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
): boolean {
  if (item.sourceId !== sourceId || item.bookUrl !== bookUrl) return false
  const itemSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const itemParsed = item.expectedLocalParsedVersion?.trim() || ''
  return itemSha === normSha && itemParsed === normParsed
}

export function nextProgressClientStamp(sourceId: string, bookUrl: string): ProgressClientStamp {
  const bookKey = progressBookKey(sourceId, bookUrl)
  const seqKey = `${PROGRESS_CLIENT_SEQ_PREFIX}${bookKey}`
  let readableClientId = ''
  let readableSeq = 0
  try {
    readableClientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
    const rawSeq = Number.parseInt(localStorage.getItem(seqKey) || '0', 10)
    readableSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? rawSeq : 0
    if (readableClientId) lastKnownPersistedClientId = readableClientId
    if (readableSeq > (lastKnownPersistedSeqByBook.get(bookKey) ?? 0)) {
      lastKnownPersistedSeqByBook.set(bookKey, readableSeq)
    }
  } catch {
    // storage unreadable
  }
  const prevEphemeralSeq = ephemeralSeqByBook.get(bookKey) ?? 0
  const knownPersistedSeq = Math.max(readableSeq, lastKnownPersistedSeqByBook.get(bookKey) ?? 0)
  try {
    let clientId = readableClientId
    if (!clientId) {
      clientId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      localStorage.setItem(PROGRESS_CLIENT_ID_KEY, clientId)
    }
    const timeBase = Date.now() * 1000 + Math.floor(Math.random() * 1000)
    const nextSeq = Math.max(knownPersistedSeq + 1, prevEphemeralSeq + 1, timeBase)
    localStorage.setItem(seqKey, String(nextSeq))
    lastKnownPersistedClientId = clientId
    lastKnownPersistedSeqByBook.set(bookKey, nextSeq)
    ephemeralSeqByBook.set(bookKey, nextSeq)
    const extras: Array<{ clientId: string; clientSeq: number }> = []
    if (prevEphemeralSeq > 0) {
      extras.push({ clientId: ephemeralClientId, clientSeq: prevEphemeralSeq })
    }
    const observedExternal = observedExternalSeqByBook.get(bookKey)
    if (observedExternal) {
      for (const [cid, seq] of observedExternal.entries()) {
        if (cid !== clientId && seq > 0) extras.push({ clientId: cid, clientSeq: seq })
      }
    }
    return { clientId, clientSeq: nextSeq, extraWatermarks: extras.length > 0 ? extras : undefined }
  } catch {
    const nextSeq = Math.max(prevEphemeralSeq + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000))
    ephemeralSeqByBook.set(bookKey, nextSeq)
    const mergedExtras = new Map<string, number>()
    const fallbackClientId = readableClientId || lastKnownPersistedClientId
    if (fallbackClientId && knownPersistedSeq > 0) {
      mergedExtras.set(fallbackClientId, knownPersistedSeq)
    }
    const observedExternal = observedExternalSeqByBook.get(bookKey)
    if (observedExternal) {
      for (const [cid, seq] of observedExternal.entries()) {
        if (seq > (mergedExtras.get(cid) ?? 0)) mergedExtras.set(cid, seq)
      }
    }
    const extraWatermarks = mergedExtras.size > 0
      ? Array.from(mergedExtras.entries()).map(([clientId, clientSeq]) => ({ clientId, clientSeq }))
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
  /** O(1) 单向链表前驱 exitId（仅保存紧邻前驱，避免同书积压时 O(N^2) 存储膨胀）。 */
  prevExitId?: string | null
  /** 兼容旧版退出记录中的前驱数组字段（仅读取，不再写入）。 */
  observedExitIds?: string[]
  /** 标记登记阶段已结束但主槽位因配额未能写入，允许本页后续 flush/重连直接恢复该退出记录。 */
  registrationSettled?: boolean
  item: OfflineProgressItem
}

export type ObservedLegacyExitRef = {
  key: string
  exitId: string
}

export type SyncExitWriteResult = {
  exitId: string | null
  prevExitId: string | null
  extraPrevExitIds?: string[]
  observedLegacyExits?: ObservedLegacyExitRef[]
  legacyExitSnapshotSucceeded: boolean
  startAt: number
}

function scanUnlinkedExitIdsForBook(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
  legacyKeySet: Set<string>,
): { prevExitId: string | null; extraPrevExitIds?: string[] } {
  const unlinked: Array<{ exitId: string; createdAt: number }> = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX) || legacyKeySet.has(key)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (
          parsed?.exitId &&
          parsed.item &&
          shouldSupersedeExistingItem(parsed.item, sourceId, bookUrl, normSha, normParsed)
        ) {
          unlinked.push({ exitId: parsed.exitId, createdAt: parsed.createdAt || 0 })
        }
      } catch {
        // ignore corrupted exit record
      }
    }
  } catch {
    return { prevExitId: null }
  }
  if (unlinked.length === 0) return { prevExitId: null }
  let latest = unlinked[0]
  for (let i = 1; i < unlinked.length; i++) {
    if (
      unlinked[i].createdAt > latest.createdAt ||
      (unlinked[i].createdAt === latest.createdAt && unlinked[i].exitId > latest.exitId)
    ) {
      latest = unlinked[i]
    }
  }
  let extraPrevExitIds: string[] | undefined
  if (unlinked.length > 1) {
    const extras: string[] = []
    for (const entry of unlinked) {
      if (entry.exitId !== latest.exitId) extras.push(entry.exitId)
    }
    if (extras.length > 0) extraPrevExitIds = extras
  }
  return { prevExitId: latest.exitId, extraPrevExitIds }
}

/**
 * 页面退出（pagehide/visibilitychange）同步兜底记录：
 * - 常规路径通过按书短键头指针 `legado_pe_h:<hash>`（空闲时保持单字符哨兵 `'_'`）实现零 `localStorage.key()` 扫描；
 * - 同步 O(1) 捕获此刻已存在的旧版按书退出键具体 `exitId`（`observedLegacyExits`），彻底杜绝等待登记锁期间误删旧版标签页新写入的记录；
 * - 仅当头指针完全缺失（首次初始化或上次写头指针因配额失败）或本次退出记录自身因配额写入失败时，才同步发现未链接的历史独立退出记录。
 */
export function writeSyncExitProgress(progress: OfflineProgressItem): SyncExitWriteResult {
  const startAt = Date.now()
  const exitId = generateProgressEventId(startAt)
  const normSha = progress.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = progress.expectedLocalParsedVersion?.trim() || ''
  const headKey = progressExitHeadKey(progress.sourceId, progress.bookUrl, normSha, normParsed)
  const legacyExitKeys = deterministicLegacyExitKeys(progress.sourceId, progress.bookUrl, normSha, normParsed)
  const legacyKeySet = new Set(legacyExitKeys)
  let observedSlotEventId: string | null = null
  let prevExitId: string | null = null
  let extraPrevExitIds: string[] | undefined
  let observedLegacyExits: ObservedLegacyExitRef[] | undefined
  let legacyExitSnapshotSucceeded = false
  let scannedUnlinked = false
  try {
    const slotKey = progressSlotKey(progress.sourceId, progress.bookUrl, normSha, normParsed)
    const slotRaw = localStorage.getItem(slotKey)
    if (slotRaw) {
      const slotParsed = JSON.parse(slotRaw) as OfflineProgressItem
      observePersistedClientWatermark(slotParsed)
      if (typeof slotParsed?.eventId === 'string' && slotParsed.eventId.length > 0) {
        observedSlotEventId = slotParsed.eventId
      }
    }
    for (const lk of legacyExitKeys) {
      const raw = localStorage.getItem(lk)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (parsed?.exitId && parsed.item && shouldSupersedeExistingItem(parsed.item, progress.sourceId, progress.bookUrl, normSha, normParsed)) {
          if (!observedLegacyExits) observedLegacyExits = []
          observedLegacyExits.push({ key: lk, exitId: parsed.exitId })
        }
      } catch {
        // ignore corrupted legacy exit record
      }
    }
    legacyExitSnapshotSucceeded = true
    const headRaw = localStorage.getItem(headKey)
    if (headRaw === EXIT_HEAD_IDLE_SENTINEL) {
      prevExitId = null
    } else if (headRaw && headRaw !== '_' && headRaw.trim().length > 0) {
      prevExitId = headRaw.trim()
    } else if (localStorage.length > 0) {
      // 兼容首次初始化或旧版 1 字符 '_' 哨兵：触发一次未链接旧退出记录发现并升级为 18 字符头指针
      scannedUnlinked = true
      const scanned = scanUnlinkedExitIdsForBook(progress.sourceId, progress.bookUrl, normSha, normParsed, legacyKeySet)
      prevExitId = scanned.prevExitId
      extraPrevExitIds = scanned.extraPrevExitIds
    }
  } catch {
    // ignore
  }
  const persistedObservedExitIds: string[] = []
  if (extraPrevExitIds) {
    for (const id of extraPrevExitIds) persistedObservedExitIds.push(id)
  }
  if (observedLegacyExits) {
    for (const ref of observedLegacyExits) {
      if (ref.exitId && ref.exitId !== prevExitId) persistedObservedExitIds.push(ref.exitId)
    }
  }
  const payload: StoredExitProgress = {
    exitId,
    originTabId: currentTabId,
    createdAt: startAt,
    observedSlotEventId,
    prevExitId,
    ...(persistedObservedExitIds.length > 0 ? { observedExitIds: persistedObservedExitIds } : {}),
    registrationSettled: false,
    item: progress,
  }
  try {
    localStorage.setItem(progressExitEventKey(exitId), JSON.stringify(payload))
    try {
      localStorage.setItem(headKey, exitId)
    } catch {
      // head pointer is best-effort; never fail exit record persistence if quota is tight
    }
    return { exitId, prevExitId, extraPrevExitIds, observedLegacyExits, legacyExitSnapshotSucceeded, startAt }
  } catch {
    if (!scannedUnlinked && legacyExitSnapshotSucceeded) {
      const scanned = scanUnlinkedExitIdsForBook(progress.sourceId, progress.bookUrl, normSha, normParsed, legacyKeySet)
      if (scanned.prevExitId) {
        const merged = new Set<string>()
        if (prevExitId) merged.add(prevExitId)
        if (extraPrevExitIds) for (const id of extraPrevExitIds) merged.add(id)
        merged.add(scanned.prevExitId)
        if (scanned.extraPrevExitIds) for (const id of scanned.extraPrevExitIds) merged.add(id)
        const all = Array.from(merged)
        prevExitId = all[0] ?? null
        extraPrevExitIds = all.length > 1 ? all.slice(1) : undefined
      }
    }
    return { exitId: null, prevExitId, extraPrevExitIds, observedLegacyExits, legacyExitSnapshotSucceeded, startAt }
  }
}

/** 仅应在持有 `withBookStorageLock` 时调用，按独立 exitId 键精确清理并同步清理头指针。 */
export function clearSyncExitProgressLocked(
  exitId?: string | null,
  sourceId?: string,
  bookUrl?: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): void {
  if (!exitId) return
  try {
    localStorage.removeItem(progressExitEventKey(exitId))
    if (sourceId && bookUrl) {
      const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
      const normParsed = expectedLocalParsedVersion?.trim() || ''
      clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, new Set([exitId]))
    }
  } catch {
    // ignore
  }
}

export function clearSyncExitProgress(
  sourceId: string,
  bookUrl: string,
  exitId?: string | null,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): Promise<void> {
  if (!exitId) return Promise.resolve()
  return withBookStorageLock(sourceId, bookUrl, () => {
    clearSyncExitProgressLocked(exitId, sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion)
  })
}

function markExitRecordSettledLocked(storageKey: string, exitId?: string | null): void {
  if (!exitId) return
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return
    const parsed = JSON.parse(raw) as StoredExitProgress
    if (parsed?.exitId === exitId && !parsed.registrationSettled) {
      localStorage.setItem(storageKey, JSON.stringify({ ...parsed, registrationSettled: true }))
    }
  } catch {
    // ignore
  }
}

function isExitRecordSupersededByConfirmed(item: OfflineProgressItem, exitId: string): boolean {
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const confirmed = lastConfirmedProgressByBook.get(progressBookKey(item.sourceId, item.bookUrl))
  if (!confirmed) return false
  const sameVersion = normSha === confirmed.sha && normParsed === confirmed.parsed
  const legacyLocal = isLocalBookRef(item) && (confirmed.sha !== '' || confirmed.parsed !== '') && (normSha === '' || normParsed === '')
  if (!sameVersion && !legacyLocal) return false
  return confirmed.pendingRemovalIds.has(exitId) || confirmed.supersededEventIds.has(exitId)
}

function isExitRecordShadowedByInMemory(item: OfflineProgressItem, exitId: string): boolean {
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
  const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
  return memEntry?.supersededIds.has(exitId) ?? false
}

function isExitRecordSupersededInMemory(item: OfflineProgressItem, exitId: string): boolean {
  return isExitRecordSupersededByConfirmed(item, exitId) || isExitRecordShadowedByInMemory(item, exitId)
}

function markPendingRemovalCleaned(sourceId: string, bookUrl: string, id: string): void {
  const confirmed = lastConfirmedProgressByBook.get(progressBookKey(sourceId, bookUrl))
  if (!confirmed) return
  if (confirmed.pendingRemovalIds.delete(id)) {
    addBoundedSupersededId(confirmed.supersededEventIds, id)
  }
}

type CausalExitWinnerResult = {
  winner: { key: string; record: StoredExitProgress }
  ancestorExitIds: Set<string>
  observedSlotEventIds: Set<string>
}

/**
 * 严格 O(N) 线性因果胜者选择（由 `promoteOrphanedExitProgress` 与 `getPendingLocalProgressForBook` 共用）：
 * - 按 `prevExitId` 与兼容 `observedExitIds` 找出无后继的末端候选，单次线性遍历选出胜者（无 O(N log N) 排序）；
 * - 沿胜者传递前驱链收集 `ancestorExitIds` 与 `observedSlotEventIds`，供同毫秒主槽位比对使用。
 */
function selectCausalExitWinner(
  entries: Array<{ key: string; record: StoredExitProgress }>,
): CausalExitWinnerResult {
  const byExitId = new Map<string, { key: string; record: StoredExitProgress }>()
  const hasSuccessor = new Set<string>()
  for (const entry of entries) {
    byExitId.set(entry.record.exitId, entry)
    if (entry.record.prevExitId) hasSuccessor.add(entry.record.prevExitId)
    if (entry.record.observedExitIds) {
      for (const pid of entry.record.observedExitIds) {
        if (pid) hasSuccessor.add(pid)
      }
    }
  }
  let winner: { key: string; record: StoredExitProgress } | null = null
  const isBetterWinner = (
    cand: { key: string; record: StoredExitProgress },
    cur: { key: string; record: StoredExitProgress },
  ): boolean => {
    const cCreated = cand.record.createdAt || 0
    const curCreated = cur.record.createdAt || 0
    if (cCreated !== curCreated) return cCreated > curCreated
    const cUpd = cand.record.item.updatedAt || 0
    const curUpd = cur.record.item.updatedAt || 0
    if (cUpd !== curUpd) return cUpd > curUpd
    // 若旧版未写 prevExitId 的退出记录（7a06fc4）与新版记录同毫秒且互为无后继末端，
    // 说明旧版写入更早（若旧版更晚，其全量扫描必然已把新版纳入 observedExitIds，新版不会仍是末端）
    const cHasChain = Object.prototype.hasOwnProperty.call(cand.record, 'prevExitId') ? 1 : 0
    const curHasChain = Object.prototype.hasOwnProperty.call(cur.record, 'prevExitId') ? 1 : 0
    if (cHasChain !== curHasChain) return cHasChain > curHasChain
    return cand.record.exitId > cur.record.exitId
  }
  for (const entry of entries) {
    if (hasSuccessor.has(entry.record.exitId)) continue
    if (!winner || isBetterWinner(entry, winner)) winner = entry
  }
  if (!winner) {
    winner = entries[0]
    for (let i = 1; i < entries.length; i++) {
      if (isBetterWinner(entries[i], winner)) winner = entries[i]
    }
  }

  const ancestorExitIds = new Set<string>()
  const observedSlotEventIds = new Set<string>()
  const visited = new Set<string>([winner.record.exitId])
  const queue: StoredExitProgress[] = [winner.record]
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    if (cur.observedSlotEventId) observedSlotEventIds.add(cur.observedSlotEventId)
    if (cur.prevExitId) {
      ancestorExitIds.add(cur.prevExitId)
      const predEntry = byExitId.get(cur.prevExitId)
      if (predEntry && !visited.has(cur.prevExitId)) {
        visited.add(cur.prevExitId)
        queue.push(predEntry.record)
      }
    }
    if (cur.observedExitIds) {
      for (const pid of cur.observedExitIds) {
        if (!pid) continue
        ancestorExitIds.add(pid)
        const predEntry = byExitId.get(pid)
        if (predEntry && !visited.has(pid)) {
          visited.add(pid)
          queue.push(predEntry.record)
        }
      }
    }
  }
  return { winner, ancestorExitIds, observedSlotEventIds }
}

function isExitWinnerSupersededByConfirmed(
  winner: { key: string; record: StoredExitProgress },
  ancestorExitIds: Set<string>,
  observedSlotEventIds: Set<string>,
  legacyKeySet: Set<string>,
): boolean {
  const item = winner.record.item
  const confirmed = lastConfirmedProgressByBook.get(progressBookKey(item.sourceId, item.bookUrl))
  if (!confirmed) return false
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const sameVersion = normSha === confirmed.sha && normParsed === confirmed.parsed
  const legacyLocal = isLocalBookRef(item) && (confirmed.sha !== '' || confirmed.parsed !== '') && (normSha === '' || normParsed === '')
  if (!sameVersion && !legacyLocal) return false
  if (confirmed.pendingRemovalIds.has(winner.record.exitId) || confirmed.supersededEventIds.has(winner.record.exitId)) {
    return true
  }
  // 仅当已确认保存成功完成了旧版按书退出键快照时，未命中前驱集合才说明写入晚于已确认保存；
  // 若确认保存时因存储不可读未能快照旧键，则仍可按严格早于 confirmedStartAt 淘汰
  if (legacyKeySet.has(winner.key) && confirmed.legacyExitSnapshotSucceeded) return false
  const strictlyAfterConfirmed =
    (confirmed.confirmedEventId != null && observedSlotEventIds.has(confirmed.confirmedEventId)) ||
    (confirmed.confirmedExitId != null && ancestorExitIds.has(confirmed.confirmedExitId))
  if (strictlyAfterConfirmed) return false
  const createdAt = winner.record.createdAt || 0
  // 仅严格早于确认发起时间戳时淘汰，避免误杀同毫秒确认完成后由其他标签页写入的新记录
  return createdAt < confirmed.confirmedStartAt
}

/**
 * 批量提升孤立或已定型（配额受限）的 `exit:` 同步记录（严格 O(N) 线性复杂度）：
 * - 单次扫描同时按 `(book, version)` 分组收集退出记录与旧格式独立键，并快照各书序号；取得锁后若该书序号变化则精准补扫本组旧格式键；
 * - 提升前统一比对已确认水位、未确认内存新进度、主槽位及精确同版本旧格式独立键；被未确认内存覆盖时仅跳过而不提前删除磁盘退出兜底；
 * - 严格保持锁序 `withBookNetworkLock`（外）→ `withBookStorageLock`（内），避免在新 PUT 在飞期间抢跑分配更高序号。
 */
async function promoteOrphanedExitProgress(filterBook?: { sourceId: string; bookUrl: string }): Promise<void> {
  const grouped = new Map<string, Array<{ key: string; record: StoredExitProgress }>>()
  const legacyItemsByGroup = new Map<string, string[]>()
  const expectedSeqByBook = new Map<string, string | null>()
  let expectedStorageSize = 0
  try {
    expectedStorageSize = localStorage.length
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as OfflineProgressItem
          if (!parsed || typeof parsed.sourceId !== 'string' || typeof parsed.bookUrl !== 'string') continue
          observePersistedClientWatermark(parsed)
          if (filterBook && (parsed.sourceId !== filterBook.sourceId || parsed.bookUrl !== filterBook.bookUrl)) continue
          const gKey = progressSlotKey(
            parsed.sourceId,
            parsed.bookUrl,
            parsed.expectedLocalFileSha256,
            parsed.expectedLocalParsedVersion,
          )
          let list = legacyItemsByGroup.get(gKey)
          if (!list) {
            list = []
            legacyItemsByGroup.set(gKey, list)
          }
          list.push(key)
        } catch {
          // ignore corrupted item
        }
        continue
      }
      if (!key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) continue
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
        const groupKey = progressSlotKey(
          parsed.item.sourceId,
          parsed.item.bookUrl,
          parsed.item.expectedLocalFileSha256,
          parsed.item.expectedLocalParsedVersion,
        )
        let bucket = grouped.get(groupKey)
        if (!bucket) {
          bucket = []
          grouped.set(groupKey, bucket)
          const bKey = progressBookKey(parsed.item.sourceId, parsed.item.bookUrl)
          if (!expectedSeqByBook.has(bKey)) {
            expectedSeqByBook.set(bKey, localStorage.getItem(`${PROGRESS_CLIENT_SEQ_PREFIX}${bKey}`))
          }
        }
        bucket.push({ key, record: parsed })
      } catch {
        // ignore corrupted exit record
      }
    }
  } catch {
    return
  }
  if (grouped.size === 0) return

  for (const [groupKey, groupEntries] of grouped.entries()) {
    const sampleItem = groupEntries[0].record.item
    const { sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion } = sampleItem
    const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = expectedLocalParsedVersion?.trim() || ''
    const bKey = progressBookKey(sourceId, bookUrl)
    const legacyKeySet = new Set(deterministicLegacyExitKeys(sourceId, bookUrl, normSha, normParsed))
    const candidateLegacyItemKeys = new Set<string>()
    for (const k of deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)) {
      const list = legacyItemsByGroup.get(k)
      if (list) for (const ik of list) candidateLegacyItemKeys.add(ik)
    }
    const exactList = legacyItemsByGroup.get(groupKey)
    if (exactList) for (const ik of exactList) candidateLegacyItemKeys.add(ik)

    await withBookNetworkLock(sourceId, bookUrl, async () => {
      await withBookStorageLock(sourceId, bookUrl, async () => {
        try {
          // 取得锁后检测本书序号变化、存储键数量变化或候选旧键消失（含旧版已分配序号但预扫描后才落盘独立事件的窗口），
          // 同时在自身提升结束后同步更新期望序号与键数，避免同书多版本提升误触发平方级自扫
          const liveSeq = localStorage.getItem(`${PROGRESS_CLIENT_SEQ_PREFIX}${bKey}`)
          const expectedSeq = expectedSeqByBook.get(bKey) ?? null
          let candidateVanished = false
          for (const ik of candidateLegacyItemKeys) {
            if (localStorage.getItem(ik) === null) {
              candidateVanished = true
              break
            }
          }
          if (liveSeq !== expectedSeq || localStorage.length !== expectedStorageSize || candidateVanished) {
            for (let i = 0; i < localStorage.length; i++) {
              const key = localStorage.key(i)
              if (!key || !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX) || candidateLegacyItemKeys.has(key)) continue
              const raw = localStorage.getItem(key)
              if (!raw) continue
              try {
                const parsed = JSON.parse(raw) as OfflineProgressItem
                if (parsed && shouldSupersedeExistingItem(parsed, sourceId, bookUrl, normSha, normParsed)) {
                  observePersistedClientWatermark(parsed)
                  candidateLegacyItemKeys.add(key)
                }
              } catch {
                // ignore
              }
            }
          }

          const liveEntries: Array<{ key: string; record: StoredExitProgress }> = []
          const cleanedExitIds = new Set<string>()
          for (const entry of groupEntries) {
            const latestRaw = localStorage.getItem(entry.key)
            if (!latestRaw) continue
            let latestRecord: StoredExitProgress
            try {
              latestRecord = JSON.parse(latestRaw) as StoredExitProgress
            } catch {
              continue
            }
            if (!latestRecord || latestRecord.exitId !== entry.record.exitId || !latestRecord.item) continue
            if (latestRecord.originTabId === currentTabId && !latestRecord.registrationSettled) continue
            // 仅在已被 200/409 确认淘汰时才物理删除退出记录；若仅被未确认内存进度覆盖，则保留磁盘兜底
            if (isExitRecordSupersededByConfirmed(latestRecord.item, latestRecord.exitId)) {
              if (removeExitKeyIfIdMatchesLocked(entry.key, latestRecord.exitId)) {
                markPendingRemovalCleaned(sourceId, bookUrl, latestRecord.exitId)
              }
              cleanedExitIds.add(latestRecord.exitId)
              continue
            }
            liveEntries.push({ key: entry.key, record: latestRecord })
          }

          if (liveEntries.length === 0) {
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
            return
          }

          const { winner, ancestorExitIds, observedSlotEventIds } = selectCausalExitWinner(liveEntries)

          const discardGroupLocked = () => {
            for (const entry of liveEntries) {
              if (removeExitKeyIfIdMatchesLocked(entry.key, entry.record.exitId)) {
                markPendingRemovalCleaned(sourceId, bookUrl, entry.record.exitId)
              }
              cleanedExitIds.add(entry.record.exitId)
            }
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
          }

          if (isExitWinnerSupersededByConfirmed(winner, ancestorExitIds, observedSlotEventIds, legacyKeySet)) {
            discardGroupLocked()
            return
          }

          const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
          // 若同版本存在尚未确认的内存新进度且该退出记录未证明更晚：跳过提升，同时把本组旧退出 ID 挂入内存前驱集合，
          // 既保留磁盘兜底直至内存新进度真正确认（200/409），又确保确认后立即原子删除旧退出记录（即使此前因不可读未能采集）
          const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
          if (memEntry) {
            const memItem = memEntry.item
            const exitStrictlyAfterMem =
              (memItem.eventId != null && observedSlotEventIds.has(memItem.eventId)) ||
              (memItem.originExitId != null && ancestorExitIds.has(memItem.originExitId))
            if (
              memEntry.supersededIds.has(winner.record.exitId) ||
              (!exitStrictlyAfterMem && (memItem.updatedAt || 0) >= (winner.record.item.updatedAt || 0))
            ) {
              for (const entry of liveEntries) {
                memEntry.supersededIds.add(entry.record.exitId)
              }
              return
            }
          }

          const existingRaw = localStorage.getItem(slotKey)
          if (existingRaw) {
            const existing = JSON.parse(existingRaw) as OfflineProgressItem
            observePersistedClientWatermark(existing)
            // 旧版按书退出键在同毫秒若与已落盘的现行主槽位共存，说明它是在该主槽位同步快照之后写入的（否则落盘时已被清除）
            const legacyExitAfterSameMsSlot =
              legacyKeySet.has(winner.key) &&
              existing.originExitId != null &&
              (existing.updatedAt || 0) === (winner.record.item.updatedAt || 0)
            const exitStrictlyAfterSlot =
              legacyExitAfterSameMsSlot ||
              (existing.eventId != null && observedSlotEventIds.has(existing.eventId)) ||
              (existing.originExitId != null && ancestorExitIds.has(existing.originExitId))
            if (!exitStrictlyAfterSlot && (existing.updatedAt || 0) >= (winner.record.item.updatedAt || 0)) {
              discardGroupLocked()
              return
            }
          }

          // 仅精确同版本的历史独立事件键可以否决当前完整版本退出记录的提升；缺失版本的历史记录不具备否决权
          const strictlyOlderLegacyItemKeys: string[] = []
          for (const ik of candidateLegacyItemKeys) {
            const raw = localStorage.getItem(ik)
            if (!raw) continue
            try {
              const existing = JSON.parse(raw) as OfflineProgressItem
              if (!existing || !shouldSupersedeExistingItem(existing, sourceId, bookUrl, normSha, normParsed)) continue
              observePersistedClientWatermark(existing)
              const existingId = typeof existing.eventId === 'string' && existing.eventId.length > 0
                ? existing.eventId
                : ik.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
              const exactVersion = matchesExactBookVersion(existing, sourceId, bookUrl, normSha, normParsed)
              if (exactVersion) {
                const exitStrictlyAfterLegacy =
                  observedSlotEventIds.has(existingId) ||
                  (existing.originExitId != null && ancestorExitIds.has(existing.originExitId))
                if (!exitStrictlyAfterLegacy && (existing.updatedAt || 0) >= (winner.record.item.updatedAt || 0)) {
                  discardGroupLocked()
                  return
                }
              }
              strictlyOlderLegacyItemKeys.push(ik)
            } catch {
              // ignore corrupted item
            }
          }

          const stamp = nextProgressClientStamp(sourceId, bookUrl)
          // 保留原 exitId 作为 eventId 与 originExitId，确保任何并发确认都能追踪到已提升的旧退出记录
          const promoted: OfflineProgressItem = {
            ...winner.record.item,
            eventId: winner.record.exitId,
            originExitId: winner.record.exitId,
            clientId: stamp.clientId,
            clientSeq: stamp.clientSeq,
          }
          const result = await enqueueOfflineProgressLocked(promoted, stamp, {
            ownExitId: winner.record.exitId,
            ownExitStorageKey: winner.key,
            skipExitChainWalk: true,
            skipLegacyItemScan: true,
            observedLegacyItemKeys: strictlyOlderLegacyItemKeys,
          })
          if (result.persisted) {
            cleanedExitIds.add(winner.record.exitId)
            for (const entry of liveEntries) {
              if (entry.key === winner.key && entry.record.exitId === winner.record.exitId) continue
              removeExitKeyIfIdMatchesLocked(entry.key, entry.record.exitId)
              cleanedExitIds.add(entry.record.exitId)
            }
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
          }
        } catch {
          // keep exit record for next retry if storage still constrained
        } finally {
          try {
            expectedSeqByBook.set(bKey, localStorage.getItem(`${PROGRESS_CLIENT_SEQ_PREFIX}${bKey}`))
            expectedStorageSize = localStorage.length
          } catch {
            // ignore
          }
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
  const persistedSlotsByBook = new Map<string, OfflineProgressItem[]>()
  const legacyItemEntries: Array<{ key: string; item: OfflineProgressItem }> = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      const isSlot = key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX)
      const isLegacyItem = !isSlot && key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)
      if (!isSlot && !isLegacyItem) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as OfflineProgressItem
        if (!parsed || typeof parsed.sourceId !== 'string' || typeof parsed.bookUrl !== 'string') continue
        observePersistedClientWatermark(parsed)
        if (filterBook && (parsed.sourceId !== filterBook.sourceId || parsed.bookUrl !== filterBook.bookUrl)) continue
        const id = typeof parsed.eventId === 'string' && parsed.eventId.length > 0
          ? parsed.eventId
          : (isLegacyItem ? key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length) : key)
        if (isSlot) {
          const item: OfflineProgressItem = { ...parsed, eventId: id }
          itemsById.set(id, item)
          const bKey = progressBookKey(item.sourceId, item.bookUrl)
          let list = persistedSlotsByBook.get(bKey)
          if (!list) {
            list = []
            persistedSlotsByBook.set(bKey, list)
          }
          list.push(item)
        } else {
          legacyItemEntries.push({ key, item: { ...parsed, eventId: id, legacyItemFormat: true } })
        }
      } catch {
        // ignore corrupted item
      }
    }
  } catch {
    // ignore
  }
  for (const memEntry of inMemoryUnpersistedByBookVersion.values()) {
    const memItem = memEntry.item
    if (filterBook && (memItem.sourceId !== filterBook.sourceId || memItem.bookUrl !== filterBook.bookUrl)) continue
    if (memItem.eventId && !itemsById.has(memItem.eventId)) {
      itemsById.set(memItem.eventId, memItem)
    }
  }
  // 按书 O(1) 索引比对同书持久主槽位与已确认水位，彻底消除跨书 O(N^2) 遍历
  for (const { key, item } of legacyItemEntries) {
    const sameBookSlots = persistedSlotsByBook.get(progressBookKey(item.sourceId, item.bookUrl))
    const supersededByPersistedSlot = sameBookSlots
      ? sameBookSlots.some((active) => {
          const activeSha = active.expectedLocalFileSha256?.trim().toLowerCase() || ''
          const activeParsed = active.expectedLocalParsedVersion?.trim() || ''
          const activeStamp = active.clientId && active.clientSeq
            ? { clientId: active.clientId, clientSeq: active.clientSeq }
            : undefined
          const cutoff = makeCutoffFromStamp(activeStamp)
          return cutoff ? shouldSupersedeExistingItem(item, active.sourceId, active.bookUrl, activeSha, activeParsed, cutoff) : false
        })
      : false
    if (supersededByPersistedSlot || isOfflineProgressSupersededByConfirmed(item)) {
      try {
        localStorage.removeItem(key)
        if (item.eventId) markPendingRemovalCleaned(item.sourceId, item.bookUrl, item.eventId)
      } catch {
        // ignore
      }
      continue
    }
    if (item.eventId && !itemsById.has(item.eventId)) {
      itemsById.set(item.eventId, item)
    }
  }
  for (const legacy of readUnmigratedLegacyQueue()) {
    observePersistedClientWatermark(legacy)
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
  supersededEventIds?: ReadonlySet<string>
  extraSupersededEventIds?: ReadonlySet<string>
  confirmedClientId?: string | null
  unobservedCutoffAt?: number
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
  if (existing.eventId && (cutoff.supersededEventIds?.has(existing.eventId) || cutoff.extraSupersededEventIds?.has(existing.eventId))) {
    return true
  }
  if (existing.originExitId && (cutoff.supersededEventIds?.has(existing.originExitId) || cutoff.extraSupersededEventIds?.has(existing.originExitId))) {
    return true
  }
  const existingClientId = existing.clientId?.trim() || ''
  const existingSeq = existing.clientSeq
  if (!existingClientId || existingSeq == null) {
    return cutoff.pruneLegacy
  }
  const clientWatermark = cutoff.maxSeqByClientId.get(existingClientId)
  if (clientWatermark !== undefined && existingSeq <= clientWatermark) {
    return true
  }
  // 当已确认保存因存储不可读/使用临时客户端未能观测磁盘水位时，严格早于确认发起时间的其他客户端旧槽位应被淘汰
  if (
    cutoff.unobservedCutoffAt != null &&
    cutoff.confirmedClientId &&
    existingClientId !== cutoff.confirmedClientId &&
    (existing.updatedAt || 0) < cutoff.unobservedCutoffAt
  ) {
    return true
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
  // 只读场景直接复用已有 Set 引用，避免在循环判断中反复复制前驱集合造成 O(N^2) 开销
  const idSet = supersededEventIds
    ? (supersededEventIds instanceof Set ? supersededEventIds : new Set(supersededEventIds))
    : undefined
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

/** O(1) 优先检查内存兜底再按 `(book, version)` 主槽位键直接读取事件，确保存储完全禁止读取时内存进度仍可正常补发。 */
export function getOfflineProgressById(
  eventId?: string,
  hint?: OfflineProgressLookupHint,
): OfflineProgressItem | null {
  if (!eventId) return null
  if (hint) {
    const slotKey = progressSlotKey(
      hint.sourceId,
      hint.bookUrl,
      hint.expectedLocalFileSha256,
      hint.expectedLocalParsedVersion,
    )
    const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
    if (memEntry?.item.eventId === eventId) return memEntry.item
    try {
      const slotRaw = localStorage.getItem(slotKey)
      if (slotRaw) {
        const parsed = JSON.parse(slotRaw) as OfflineProgressItem
        if (parsed?.eventId === eventId) return parsed
      }
      const direct = localStorage.getItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
      if (direct) {
        const parsed = JSON.parse(direct) as OfflineProgressItem
        if (parsed && parsed.sourceId === hint.sourceId && parsed.bookUrl === hint.bookUrl) {
          return { ...parsed, eventId, legacyItemFormat: true }
        }
      }
      if (eventId.startsWith('legacy:') || localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
        return readUnmigratedLegacyQueue().find(
          (item) => item.eventId === eventId && item.sourceId === hint.sourceId && item.bookUrl === hint.bookUrl,
        ) ?? null
      }
    } catch {
      // ignore storage read errors (e.g., SecurityError)
    }
    return null
  }
  for (const memEntry of inMemoryUnpersistedByBookVersion.values()) {
    if (memEntry.item.eventId === eventId) return memEntry.item
  }
  try {
    const direct = localStorage.getItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
    if (direct) {
      const parsed = JSON.parse(direct) as OfflineProgressItem
      if (parsed && typeof parsed.sourceId === 'string' && typeof parsed.bookUrl === 'string') {
        return { ...parsed, eventId, legacyItemFormat: true }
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

export function isItemSupersededByInMemoryEntry(item: OfflineProgressItem): boolean {
  if (inMemoryUnpersistedByBookVersion.size === 0) return false
  const itemSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const itemParsed = item.expectedLocalParsedVersion?.trim() || ''
  const exactKey = progressSlotKey(item.sourceId, item.bookUrl, itemSha, itemParsed)
  const checkEntry = (memEntry: InMemoryUnpersistedEntry): boolean => {
    const memItem = memEntry.item
    if (memItem.sourceId !== item.sourceId || memItem.bookUrl !== item.bookUrl) return false
    if (memItem.eventId && item.eventId && memItem.eventId === item.eventId) return false
    const memSha = memItem.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const memParsed = memItem.expectedLocalParsedVersion?.trim() || ''
    // 直接复用入队时预构建的只读 cutoff，O(1) 零水位遍历与零集合复制
    return memEntry.cutoff
      ? shouldSupersedeExistingItem(item, memItem.sourceId, memItem.bookUrl, memSha, memParsed, memEntry.cutoff)
      : false
  }
  const exactMem = inMemoryUnpersistedByBookVersion.get(exactKey)
  if (exactMem && checkEntry(exactMem)) return true
  if (isLocalBookRef(item) && (itemSha === '' || itemParsed === '')) {
    for (const memEntry of inMemoryUnpersistedByBookVersion.values()) {
      if (checkEntry(memEntry)) return true
    }
  }
  return false
}

export function isOfflineProgressSupersededByConfirmed(item: OfflineProgressItem): boolean {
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
      extraSupersededEventIds: confirmed.pendingRemovalIds,
      confirmedClientId: confirmed.confirmedClientId,
      unobservedCutoffAt: confirmed.unobservedDiskWatermarkPossible ? confirmed.confirmedStartAt : undefined,
    },
  )
}

export function isOfflineProgressSupersededInMemory(item: OfflineProgressItem): boolean {
  return isItemSupersededByInMemoryEntry(item) || isOfflineProgressSupersededByConfirmed(item)
}

export type EnqueueOfflineOptions = {
  ownExitId?: string | null
  ownExitStorageKey?: string | null
  prevExitId?: string | null
  extraPrevExitIds?: readonly string[]
  observedLegacyExits?: readonly ObservedLegacyExitRef[]
  observedLegacyItemKeys?: readonly string[]
  legacyExitSnapshotSucceeded?: boolean
  saveStartAt?: number
  skipExitChainWalk?: boolean
  skipLegacyItemScan?: boolean
}

/**
 * 在已持有 `withBookStorageLock` 内部执行单键原子落盘：
 * 1. 普通登记与提升统一持久化 `originExitId`，确保同毫秒后续退出记录总能识别前驱主槽位；
 * 2. 本次操作的 `supersededEventIds` 保持完整无截断（确保超过 64 条前驱时确认清理仍全部删净），长期内存缓存再做有界回收；
 * 3. 旧版按书退出键仅清理同步开始时已观察到的具体 `exitId`（`observedLegacyExits`），彻底杜绝等待登记锁期间误删新记录。
 */
export async function enqueueOfflineProgressLocked(
  progress: OfflineProgressItem,
  stamp?: ProgressClientStamp,
  options?: EnqueueOfflineOptions,
): Promise<{ eventId: string; persisted: boolean; exitRetained: boolean; supersededEventIds: string[] }> {
  const ownExitId = options?.ownExitId ?? null
  const ownExitStorageKey = ownExitId ? (options?.ownExitStorageKey || progressExitEventKey(ownExitId)) : null
  const eventId = progress.eventId || generateProgressEventId()
  const originExitId = progress.originExitId ?? ownExitId ?? undefined
  const entry: OfflineProgressItem = { ...progress, eventId, originExitId }
  delete entry.legacyItemFormat
  const normSha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = entry.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const headKey = progressExitHeadKey(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const bookSlotKeys = deterministicBookSlotKeys(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const legacyKeySet = new Set(deterministicLegacyExitKeys(entry.sourceId, entry.bookUrl, normSha, normParsed))
  const saveStartAt = options?.saveStartAt ?? entry.updatedAt ?? Date.now()

  // 仅收集仍有外部重放可能的已持久化前驱 ID（绝不将纯内存旧 memItem.eventId 累积进前驱集合）
  const newPersistedSupersededIds: string[] = []
  const chainExitIdsToClean: string[] = []
  const legacyExitKeysToClean: ObservedLegacyExitRef[] = []
  const legacyItemKeysToClean: string[] = []
  const existingMemEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
  let storageReadFailed = false

  try {
    for (const k of bookSlotKeys) {
      const raw = localStorage.getItem(k)
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        observePersistedClientWatermark(item)
        if (item?.eventId && item.eventId !== eventId && shouldSupersedeExistingItem(item, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
          newPersistedSupersededIds.push(item.eventId)
          if (item.originExitId) newPersistedSupersededIds.push(item.originExitId)
        }
      } catch {
        // ignore
      }
    }
    // 仅处理同步开始时已观察到的旧版按书退出键，避免误删等待登记锁期间由旧版标签页新写入的记录
    if (options?.observedLegacyExits) {
      for (const ref of options.observedLegacyExits) {
        if (ref.key === ownExitStorageKey) continue
        if (ref.exitId !== ownExitId && ref.exitId !== eventId) {
          newPersistedSupersededIds.push(ref.exitId)
        }
        legacyExitKeysToClean.push(ref)
      }
    }
    if (!options?.skipExitChainWalk) {
      const visited = new Set<string>()
      const seeds: string[] = []
      if (options?.prevExitId) seeds.push(options.prevExitId)
      if (options?.extraPrevExitIds) {
        for (const extraId of options.extraPrevExitIds) {
          if (extraId) seeds.push(extraId)
        }
      }
      let seedIdx = 0
      while (seedIdx < seeds.length) {
        const curId = seeds[seedIdx++]
        if (!curId || visited.has(curId)) continue
        visited.add(curId)
        const raw = localStorage.getItem(progressExitEventKey(curId))
        if (!raw) {
          if (curId !== ownExitId && curId !== eventId) newPersistedSupersededIds.push(curId)
          continue
        }
        try {
          const parsed = JSON.parse(raw) as StoredExitProgress
          if (!parsed?.item || !shouldSupersedeExistingItem(parsed.item, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
            continue
          }
          if (curId !== ownExitId && curId !== eventId) {
            newPersistedSupersededIds.push(curId)
            chainExitIdsToClean.push(curId)
          }
          if (parsed.observedExitIds) {
            for (const oldPred of parsed.observedExitIds) {
              if (oldPred && oldPred !== ownExitId && oldPred !== eventId && !visited.has(oldPred)) {
                seeds.push(oldPred)
              }
            }
          }
          if (parsed.prevExitId && !visited.has(parsed.prevExitId)) {
            seeds.push(parsed.prevExitId)
          }
        } catch {
          // ignore corrupted exit record
        }
      }
      // 无论当前是否持有旧头指针还是处于空闲哨兵状态，异步登记阶段统一扫描同书未链接退出记录，
      // 通过传递前驱图精确排除任何观测到本次 ownExitId/eventId 的较晚记录，确保跨标签页确认前完成前驱清理
      const sameBookExitsById = new Map<string, StoredExitProgress>()
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX) || legacyKeySet.has(key)) continue
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as StoredExitProgress
          if (
            !parsed?.exitId ||
            !parsed.item ||
            !shouldSupersedeExistingItem(parsed.item, entry.sourceId, entry.bookUrl, normSha, normParsed)
          ) {
            continue
          }
          sameBookExitsById.set(parsed.exitId, parsed)
        } catch {
          // ignore corrupted exit record
        }
      }
      if (sameBookExitsById.size > 0) {
        const reachesCurrentMemo = new Map<string, boolean>()
        const reachesCurrent = (targetId: string, stack: Set<string>): boolean => {
          const cached = reachesCurrentMemo.get(targetId)
          if (cached !== undefined) return cached
          if (ownExitId != null && targetId === ownExitId) return true
          if (stack.has(targetId)) return false
          const rec = sameBookExitsById.get(targetId)
          if (!rec) return false
          if (rec.observedSlotEventId === eventId) {
            reachesCurrentMemo.set(targetId, true)
            return true
          }
          stack.add(targetId)
          let found = false
          if (rec.prevExitId && ((ownExitId != null && rec.prevExitId === ownExitId) || reachesCurrent(rec.prevExitId, stack))) {
            found = true
          }
          if (!found && rec.observedExitIds) {
            for (const pid of rec.observedExitIds) {
              if (pid && ((ownExitId != null && pid === ownExitId) || reachesCurrent(pid, stack))) {
                found = true
                break
              }
            }
          }
          stack.delete(targetId)
          reachesCurrentMemo.set(targetId, found)
          return found
        }
        for (const [candidateId, parsed] of sameBookExitsById.entries()) {
          if (candidateId === ownExitId || candidateId === eventId || visited.has(candidateId)) continue
          if (parsed.originTabId === currentTabId && !parsed.registrationSettled) continue
          if (reachesCurrent(candidateId, new Set<string>())) continue
          if ((parsed.createdAt || 0) <= saveStartAt) {
            visited.add(candidateId)
            newPersistedSupersededIds.push(candidateId)
            chainExitIdsToClean.push(candidateId)
          }
        }
      }
    }
    if (options?.observedLegacyItemKeys && options.observedLegacyItemKeys.length > 0) {
      for (const key of options.observedLegacyItemKeys) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as OfflineProgressItem
          const id = typeof parsed?.eventId === 'string' && parsed.eventId.length > 0
            ? parsed.eventId
            : key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
          if (parsed && id !== eventId && shouldSupersedeExistingItem({ ...parsed, eventId: id, legacyItemFormat: true }, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
            newPersistedSupersededIds.push(id)
            legacyItemKeysToClean.push(key)
          }
        } catch {
          // ignore
        }
      }
    } else if (!options?.skipLegacyItemScan) {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key || !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as OfflineProgressItem
          const id = typeof parsed?.eventId === 'string' && parsed.eventId.length > 0
            ? parsed.eventId
            : key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
          if (parsed && id !== eventId && shouldSupersedeExistingItem({ ...parsed, eventId: id, legacyItemFormat: true }, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
            newPersistedSupersededIds.push(id)
            legacyItemKeysToClean.push(key)
          }
        } catch {
          // ignore
        }
      }
    }
    if (localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
      for (const legacy of readUnmigratedLegacyQueue()) {
        if (legacy.eventId && legacy.eventId !== eventId && shouldSupersedeExistingItem(legacy, entry.sourceId, entry.bookUrl, normSha, normParsed)) {
          newPersistedSupersededIds.push(legacy.eventId)
        }
      }
    }
  } catch {
    storageReadFailed = true
  }

  // 原地复用已有内存持久化前驱集合且不对本次操作待清理集合做 64 条截断，防止超过 64 条前驱时残留旧记录重放
  const effectiveStamp = stamp ?? (entry.clientId && entry.clientSeq ? { clientId: entry.clientId, clientSeq: entry.clientSeq } : undefined)
  let carriedMemSupersededSet: Set<string> | null = existingMemEntry ? existingMemEntry.supersededIds : null
  for (const k of bookSlotKeys) {
    if (k === slotKey) continue
    const otherMem = inMemoryUnpersistedByBookVersion.get(k)
    if (otherMem && otherMem.supersededIds.size > 0) {
      if (!carriedMemSupersededSet) carriedMemSupersededSet = new Set<string>()
      for (const id of otherMem.supersededIds) carriedMemSupersededSet.add(id)
    }
  }
  if (newPersistedSupersededIds.length > 0) {
    if (!carriedMemSupersededSet) carriedMemSupersededSet = new Set<string>()
    for (const id of newPersistedSupersededIds) carriedMemSupersededSet.add(id)
  }
  const supersededEventIds = carriedMemSupersededSet && carriedMemSupersededSet.size > 0
    ? Array.from(carriedMemSupersededSet)
    : []

  const cutoff = makeCutoffFromStamp(effectiveStamp, carriedMemSupersededSet ?? undefined)

  const serialized = JSON.stringify(entry)
  let persisted = false
  let exitRetained = false
  try {
    localStorage.setItem(slotKey, serialized)
    persisted = true
  } catch {
    if (ownExitId && ownExitStorageKey) {
      let ownExitBackup: string | null = null
      let headBackup: string | null = null
      try {
        const raw = localStorage.getItem(ownExitStorageKey)
        if (raw !== null) {
          ownExitBackup = raw
          localStorage.removeItem(ownExitStorageKey)
        }
        const curHead = localStorage.getItem(headKey)
        if (curHead === ownExitId) {
          headBackup = curHead
          localStorage.removeItem(headKey)
        }
        localStorage.setItem(slotKey, serialized)
        persisted = true
      } catch {
        if (ownExitBackup !== null) {
          try {
            localStorage.setItem(ownExitStorageKey, ownExitBackup)
            markExitRecordSettledLocked(ownExitStorageKey, ownExitId)
            exitRetained = true
          } catch {
            // ignore restore error
          }
        }
        if (headBackup !== null) {
          try {
            localStorage.setItem(headKey, headBackup)
          } catch {
            // ignore restore error
          }
        }
      }
    }
  }

  if (!persisted) {
    if (!exitRetained) {
      for (const k of bookSlotKeys) {
        if (k === slotKey) continue
        const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
        if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          inMemoryUnpersistedByBookVersion.delete(k)
        }
      }
      const memSupersededSet = carriedMemSupersededSet ?? new Set<string>()
      const memCutoff = makeCutoffFromStamp(effectiveStamp, memSupersededSet)
      inMemoryUnpersistedByBookVersion.set(slotKey, {
        item: entry,
        stamp: effectiveStamp,
        cutoff: memCutoff,
        supersededIds: memSupersededSet,
        legacyExitSnapshotSucceeded: options?.legacyExitSnapshotSucceeded ?? !storageReadFailed,
        unobservedDiskWatermarkPossible: storageReadFailed || effectiveStamp?.clientId === ephemeralClientId,
      })
    } else {
      for (const k of bookSlotKeys) {
        const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
        if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          inMemoryUnpersistedByBookVersion.delete(k)
        }
      }
    }
    return { eventId, persisted: false, exitRetained, supersededEventIds }
  }

  // 主槽位已安全落盘：清理内存兜底、自身退出键（兼容新旧格式）、已证明更早的前驱退出链、已观察到的历史独立事件键、旧槽位与旧数组匹配项
  for (const k of bookSlotKeys) {
    const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
    if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
      inMemoryUnpersistedByBookVersion.delete(k)
    }
  }
  try {
    const cleanedExitIds = new Set<string>()
    if (ownExitId && ownExitStorageKey) {
      removeExitKeyIfIdMatchesLocked(ownExitStorageKey, ownExitId)
      cleanedExitIds.add(ownExitId)
    }
    for (const prevExitId of chainExitIdsToClean) {
      localStorage.removeItem(progressExitEventKey(prevExitId))
      cleanedExitIds.add(prevExitId)
    }
    for (const legacyExit of legacyExitKeysToClean) {
      removeExitKeyIfIdMatchesLocked(legacyExit.key, legacyExit.exitId)
      cleanedExitIds.add(legacyExit.exitId)
    }
    clearExitHeadIfMatchingLocked(entry.sourceId, entry.bookUrl, normSha, normParsed, cleanedExitIds)
    for (const legacyItemKey of legacyItemKeysToClean) {
      localStorage.removeItem(legacyItemKey)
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
  options?: EnqueueOfflineOptions,
): Promise<{ eventId: string; persisted: boolean; exitRetained: boolean; supersededEventIds: string[] }> {
  return withBookStorageLock(progress.sourceId, progress.bookUrl, () =>
    enqueueOfflineProgressLocked(progress, stamp, options),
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

function cleanLegacyItemKeysForBookLocked(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
  cutoff?: SupersedeCutoff,
): boolean {
  let failed = false
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as OfflineProgressItem
        const id = typeof parsed?.eventId === 'string' && parsed.eventId.length > 0
          ? parsed.eventId
          : key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
        if (parsed && shouldSupersedeExistingItem({ ...parsed, eventId: id, legacyItemFormat: true }, sourceId, bookUrl, normSha, normParsed, cutoff)) {
          keysToRemove.push(key)
        }
      } catch {
        // ignore corrupted item
      }
    }
    for (const key of keysToRemove) {
      try {
        localStorage.removeItem(key)
      } catch {
        failed = true
      }
    }
  } catch {
    failed = true
  }
  return failed
}

export type PruneOfflineOptions = {
  saveStartAt?: number
  legacyExitSnapshotSucceeded?: boolean
  ownPersisted?: boolean
}

async function pruneOfflineProgressBeforeLocked(
  sourceId: string,
  bookUrl: string,
  stamp: ProgressClientStamp,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
  supersededEventIds?: Iterable<string>,
  ownEventId?: string,
  ownExitId?: string | null,
  options?: PruneOfflineOptions | number,
): Promise<void> {
  const opts: PruneOfflineOptions = typeof options === 'number' ? { saveStartAt: options } : (options ?? {})
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const bookKey = progressBookKey(sourceId, bookUrl)
  const confirmedStartAt = opts.saveStartAt ?? Date.now()
  const predecessorIds = new Set<string>(supersededEventIds ?? [])
  const matchIds = new Set<string>(predecessorIds)
  if (ownEventId) matchIds.add(ownEventId)
  if (ownExitId) matchIds.add(ownExitId)
  const cutoff = makeCutoffFromStamp(stamp, matchIds)!
  let exitKeyFailed = false
  let legacyExitFailed = false
  let slotFailed = false
  let legacyItemFailed = false
  let legacyArrayFailed = false
  const failedDirectExitIds = new Set<string>()
  const ownEventPersisted = opts.ownPersisted ?? (ownExitId != null)

  const bookSlotKeys = deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)
  for (const k of bookSlotKeys) {
    const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
    if (memItem && shouldSupersedeExistingItem(memItem, sourceId, bookUrl, normSha, normParsed, cutoff)) {
      inMemoryUnpersistedByBookVersion.delete(k)
    }
  }

  try {
    for (const exitIdToClean of matchIds) {
      try {
        localStorage.removeItem(progressExitEventKey(exitIdToClean))
      } catch {
        exitKeyFailed = true
        failedDirectExitIds.add(exitIdToClean)
      }
    }
    // 兼容旧按书退出键：仅清理登记时已观察到（命中 matchIds）的旧退出记录，绝不误删旧版标签页并发写入的新退出记录
    for (const lk of deterministicLegacyExitKeys(sourceId, bookUrl, normSha, normParsed)) {
      let raw: string | null = null
      try {
        raw = localStorage.getItem(lk)
      } catch {
        legacyExitFailed = true
        continue
      }
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (parsed?.exitId && matchIds.has(parsed.exitId)) {
          if (!removeExitKeyIfIdMatchesLocked(lk, parsed.exitId)) {
            legacyExitFailed = true
          }
        }
      } catch {
        // ignore
      }
    }
    clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, matchIds)
    if (ownEventId) {
      try {
        localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${ownEventId}`)
      } catch {
        legacyItemFailed = true
      }
    }
    if (cleanLegacyItemKeysForBookLocked(sourceId, bookUrl, normSha, normParsed, cutoff)) {
      legacyItemFailed = true
    }
    for (const k of bookSlotKeys) {
      let raw: string | null = null
      try {
        raw = localStorage.getItem(k)
      } catch {
        slotFailed = true
        continue
      }
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff)) {
          try {
            localStorage.removeItem(k)
          } catch {
            slotFailed = true
          }
        }
      } catch {
        // ignore
      }
    }
    try {
      await removeLegacyQueueMatching((item) =>
        shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff),
      )
    } catch {
      legacyArrayFailed = true
    }
  } catch {
    slotFailed = true
  }

  const anyStorageCleanFailed = exitKeyFailed || legacyExitFailed || slotFailed || legacyItemFailed || legacyArrayFailed
  const unresolvedPendingIds = new Set<string>()
  if (anyStorageCleanFailed) {
    // 若任一存储位置清理中断（如读旧按书键/槽位/旧数组时抛 SecurityError），
    // 不能仅因 removeItem(exit:<id>) 空删成功就认为前驱已从所有存储位置消失，必须把真实持久化前驱保留在无截断 pendingRemovalIds 中；
    // 从未落盘的纯内存 ownEventId 不进入 pendingRemovalIds，避免无界增长。
    const locationWideFailure = legacyExitFailed || slotFailed || legacyItemFailed || legacyArrayFailed
    for (const id of predecessorIds) {
      if (locationWideFailure || failedDirectExitIds.has(id)) {
        unresolvedPendingIds.add(id)
      }
    }
    if (ownExitId && (locationWideFailure || failedDirectExitIds.has(ownExitId))) {
      unresolvedPendingIds.add(ownExitId)
    }
    if (ownEventId && ownEventPersisted && (locationWideFailure || failedDirectExitIds.has(ownEventId))) {
      unresolvedPendingIds.add(ownEventId)
    }
  }

  const snapshotSucceeded = opts.legacyExitSnapshotSucceeded ?? !anyStorageCleanFailed
  const unobservedDisk = anyStorageCleanFailed || !snapshotSucceeded || stamp.clientId === ephemeralClientId

  const prev = lastConfirmedProgressByBook.get(bookKey)
  if (!prev || prev.sha !== normSha || prev.parsed !== normParsed) {
    const trackedIds = new Set<string>()
    for (const id of predecessorIds) {
      if (!unresolvedPendingIds.has(id)) addBoundedSupersededId(trackedIds, id)
    }
    lastConfirmedProgressByBook.set(bookKey, {
      sha: normSha,
      parsed: normParsed,
      pruneLegacy: true,
      maxSeqByClientId: new Map(cutoff.maxSeqByClientId),
      supersededEventIds: trackedIds,
      pendingRemovalIds: unresolvedPendingIds,
      confirmedStartAt,
      confirmedExitId: ownExitId ?? null,
      confirmedEventId: ownEventId ?? null,
      confirmedClientId: stamp.clientId || null,
      legacyExitSnapshotSucceeded: snapshotSucceeded,
      unobservedDiskWatermarkPossible: unobservedDisk,
    })
  } else {
    prev.pruneLegacy = true
    if (confirmedStartAt >= prev.confirmedStartAt) {
      prev.confirmedStartAt = confirmedStartAt
      prev.confirmedExitId = ownExitId ?? null
      prev.confirmedEventId = ownEventId ?? null
      prev.confirmedClientId = stamp.clientId || null
      prev.legacyExitSnapshotSucceeded = snapshotSucceeded
      prev.unobservedDiskWatermarkPossible = unobservedDisk
    }
    for (const [cid, seq] of cutoff.maxSeqByClientId.entries()) {
      const existing = prev.maxSeqByClientId.get(cid) ?? 0
      if (seq > existing) prev.maxSeqByClientId.set(cid, seq)
    }
    if (!anyStorageCleanFailed) {
      for (const id of matchIds) prev.pendingRemovalIds.delete(id)
    }
    for (const id of unresolvedPendingIds) prev.pendingRemovalIds.add(id)
    for (const id of predecessorIds) {
      if (!prev.pendingRemovalIds.has(id)) addBoundedSupersededId(prev.supersededEventIds, id)
    }
  }
}

/**
 * 在线保存成功或确认版本失效后在 `withBookStorageLock` 内原子调用：
 * - 清理内存未落盘兜底、本书确定性槽位（仅当命中被取代事件）、自身及前驱退出记录（含兼容旧退出键与头指针）、历史独立事件键与旧数组匹配项；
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
  options?: PruneOfflineOptions | number,
): Promise<void> {
  return withBookStorageLock(sourceId, bookUrl, () =>
    pruneOfflineProgressBeforeLocked(
      sourceId,
      bookUrl,
      stamp,
      expectedLocalFileSha256,
      expectedLocalParsedVersion,
      supersededEventIds,
      ownEventId,
      ownExitId,
      options,
    ),
  )
}

/**
 * 离线补发确认（200 或 409）后原子清理：
 * - 若确认的是内存未落盘进度，保留其携带的 `stamp` 与 `supersededIds` 并原子清理所有已被取代的持久化前驱（防止旧主槽位/退出记录在后续补发中重放）；
 * - 若确认的是持久化主槽位/旧格式事件，同时淘汰同版本严格更早的内存未落盘进度，防止旧内存进度在下次补发中倒灌覆盖已确认新进度。
 */
export function confirmOfflineProgressSubmitted(item: OfflineProgressItem): Promise<void> {
  return withBookStorageLock(item.sourceId, item.bookUrl, async () => {
    const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = item.expectedLocalParsedVersion?.trim() || ''
    const slotKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
    const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
    if (memEntry && item.eventId && memEntry.item.eventId === item.eventId) {
      const memStamp =
        memEntry.stamp ??
        (item.clientId && item.clientSeq ? { clientId: item.clientId, clientSeq: item.clientSeq } : { clientId: '', clientSeq: 0 })
      const memSuperseded = Array.from(memEntry.supersededIds)
      inMemoryUnpersistedByBookVersion.delete(slotKey)
      await pruneOfflineProgressBeforeLocked(
        item.sourceId,
        item.bookUrl,
        memStamp,
        item.expectedLocalFileSha256,
        item.expectedLocalParsedVersion,
        memSuperseded,
        item.eventId,
        item.originExitId ?? null,
        {
          saveStartAt: item.updatedAt,
          legacyExitSnapshotSucceeded: memEntry.legacyExitSnapshotSucceeded,
          ownPersisted: false,
        },
      )
      return
    }
    // 持久化事件确认后，协调淘汰同版本严格更早或同客户端低序号的内存未落盘进度，防止旧内存进度倒灌覆盖
    const bookSlotKeys = deterministicBookSlotKeys(item.sourceId, item.bookUrl, normSha, normParsed)
    const evictedEphemeralWatermarks: Array<{ clientId: string; clientSeq: number }> = []
    for (const k of bookSlotKeys) {
      const staleMem = inMemoryUnpersistedByBookVersion.get(k)
      if (!staleMem) continue
      const memItem = staleMem.item
      const sameClientOlder =
        Boolean(item.clientId && memItem.clientId === item.clientId && item.clientSeq != null && memItem.clientSeq != null && memItem.clientSeq <= item.clientSeq)
      const memDidNotSupersedeConfirmed =
        !(item.eventId && staleMem.supersededIds.has(item.eventId)) &&
        !(item.originExitId && staleMem.supersededIds.has(item.originExitId))
      const strictlyOlderTimestamp = memDidNotSupersedeConfirmed && (memItem.updatedAt || 0) < (item.updatedAt || 0)
      if (sameClientOlder || strictlyOlderTimestamp) {
        if (memItem.clientId && memItem.clientSeq && memItem.clientSeq > 0) {
          evictedEphemeralWatermarks.push({ clientId: memItem.clientId, clientSeq: memItem.clientSeq })
        }
        inMemoryUnpersistedByBookVersion.delete(k)
      }
    }
    if (item.eventId) {
      try {
        localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${item.eventId}`)
        const slotRaw = localStorage.getItem(slotKey)
        if (slotRaw) {
          try {
            const parsed = JSON.parse(slotRaw) as OfflineProgressItem
            if (parsed?.eventId === item.eventId) localStorage.removeItem(slotKey)
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
      await removeLegacyQueueMatching((legacy) =>
        legacy.eventId === item.eventId && legacy.sourceId === item.sourceId && legacy.bookUrl === item.bookUrl,
      )
    }
    if ((item.clientId && item.clientSeq && item.clientSeq > 0) || evictedEphemeralWatermarks.length > 0) {
      const bookKey = progressBookKey(item.sourceId, item.bookUrl)
      const prev = lastConfirmedProgressByBook.get(bookKey)
      if (!prev || prev.sha !== normSha || prev.parsed !== normParsed) {
        const wmMap = new Map<string, number>()
        if (item.clientId && item.clientSeq && item.clientSeq > 0) wmMap.set(item.clientId, item.clientSeq)
        for (const wm of evictedEphemeralWatermarks) {
          const cur = wmMap.get(wm.clientId) ?? 0
          if (wm.clientSeq > cur) wmMap.set(wm.clientId, wm.clientSeq)
        }
        lastConfirmedProgressByBook.set(bookKey, {
          sha: normSha,
          parsed: normParsed,
          pruneLegacy: false,
          maxSeqByClientId: wmMap,
          supersededEventIds: new Set<string>(),
          pendingRemovalIds: new Set<string>(),
          confirmedStartAt: item.updatedAt || 0,
          confirmedExitId: item.originExitId ?? null,
          confirmedEventId: item.eventId ?? null,
          confirmedClientId: item.clientId || null,
          legacyExitSnapshotSucceeded: true,
          unobservedDiskWatermarkPossible: false,
        })
      } else {
        if (item.clientId && item.clientSeq && item.clientSeq > 0) {
          const existing = prev.maxSeqByClientId.get(item.clientId) ?? 0
          if (item.clientSeq > existing) prev.maxSeqByClientId.set(item.clientId, item.clientSeq)
        }
        for (const wm of evictedEphemeralWatermarks) {
          const existing = prev.maxSeqByClientId.get(wm.clientId) ?? 0
          if (wm.clientSeq > existing) prev.maxSeqByClientId.set(wm.clientId, wm.clientSeq)
        }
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
      const slotKey = progressSlotKey(sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion)
      const memItem = inMemoryUnpersistedByBookVersion.get(slotKey)?.item
      if (memItem?.eventId === eventId) {
        inMemoryUnpersistedByBookVersion.delete(slotKey)
      }
      try {
        localStorage.removeItem(`${OFFLINE_PROGRESS_ITEM_PREFIX}${eventId}`)
        const slotRaw = localStorage.getItem(slotKey)
        if (slotRaw) {
          try {
            const parsed = JSON.parse(slotRaw) as OfflineProgressItem
            if (parsed?.eventId === eventId) localStorage.removeItem(slotKey)
          } catch {
            // ignore
          }
        }
        markPendingRemovalCleaned(sourceId, bookUrl, eventId)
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
    const bookSlotKeys = deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)
    for (const k of bookSlotKeys) {
      const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
      if (memItem && shouldSupersedeExistingItem(memItem, sourceId, bookUrl, normSha, normParsed)) {
        inMemoryUnpersistedByBookVersion.delete(k)
      }
    }
    try {
      for (const k of bookSlotKeys) {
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
      cleanLegacyItemKeysForBookLocked(sourceId, bookUrl, normSha, normParsed)
      await removeLegacyQueueMatching((item) => shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed))
    } catch {
      // ignore
    }
  })
}

/**
 * 查询某本书当前仍未成功同步的同版本本地待发进度（开书补发失败时的兜底恢复源），
 * 与批量提升共用 `selectCausalExitWinner` 因果胜者逻辑，确保同毫秒退出记录提升失败时仍优先恢复真正较新的退出进度。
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
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  let memCandidate: OfflineProgressItem | null = null
  const memItem = inMemoryUnpersistedByBookVersion.get(slotKey)?.item
  if (memItem && matchesExactVersion(memItem) && !isOfflineProgressSupersededInMemory(memItem)) {
    memCandidate = memItem
  }

  let slotCandidate: OfflineProgressItem | null = null
  const exitEntries: Array<{ key: string; record: StoredExitProgress }> = []
  const legacyCandidates: OfflineProgressItem[] = []
  try {
    const slotRaw = localStorage.getItem(slotKey)
    if (slotRaw) {
      const parsed = JSON.parse(slotRaw) as OfflineProgressItem
      observePersistedClientWatermark(parsed)
      if (parsed && matchesExactVersion(parsed) && !isOfflineProgressSupersededInMemory(parsed)) {
        slotCandidate = parsed
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as StoredExitProgress
          if (parsed?.item && matchesExactVersion(parsed.item) && !isExitRecordSupersededInMemory(parsed.item, parsed.exitId)) {
            exitEntries.push({ key, record: parsed })
          }
        } catch {
          // ignore
        }
      } else if (key.startsWith(OFFLINE_PROGRESS_ITEM_PREFIX)) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as OfflineProgressItem
          observePersistedClientWatermark(parsed)
          const id = typeof parsed?.eventId === 'string' && parsed.eventId.length > 0
            ? parsed.eventId
            : key.slice(OFFLINE_PROGRESS_ITEM_PREFIX.length)
          const item: OfflineProgressItem = { ...parsed, eventId: id, legacyItemFormat: true }
          if (parsed && matchesExactVersion(item) && !isOfflineProgressSupersededInMemory(item)) {
            legacyCandidates.push(item)
          }
        } catch {
          // ignore
        }
      }
    }
    if (localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
      for (const legacy of readUnmigratedLegacyQueue()) {
        observePersistedClientWatermark(legacy)
        if (matchesExactVersion(legacy) && !isOfflineProgressSupersededInMemory(legacy)) {
          legacyCandidates.push(legacy)
        }
      }
    }
  } catch {
    // ignore
  }

  const candidates: OfflineProgressItem[] = []
  if (exitEntries.length > 0) {
    const legacyKeySet = new Set(deterministicLegacyExitKeys(sourceId, bookUrl, normSha, normParsed))
    const { winner, ancestorExitIds, observedSlotEventIds } = selectCausalExitWinner(exitEntries)
    const exitStrictlyAfter = (existing: OfflineProgressItem | null): boolean =>
      existing !== null && (
        (legacyKeySet.has(winner.key) &&
          existing.originExitId != null &&
          (existing.updatedAt || 0) === (winner.record.item.updatedAt || 0)) ||
        (existing.eventId != null && observedSlotEventIds.has(existing.eventId)) ||
        (existing.originExitId != null && ancestorExitIds.has(existing.originExitId))
      )
    if (slotCandidate && exitStrictlyAfter(slotCandidate)) {
      slotCandidate = null
    }
    if (memCandidate && exitStrictlyAfter(memCandidate)) {
      memCandidate = null
    }
    candidates.push(winner.record.item)
  }
  if (memCandidate) candidates.push(memCandidate)
  if (slotCandidate) candidates.push(slotCandidate)
  for (const legacy of legacyCandidates) candidates.push(legacy)

  if (candidates.length === 0) return null
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    const cand = candidates[i]
    // 1. 同客户端严格按单调序号比较（优先于存储格式）
    const candClient = cand.clientId?.trim() || ''
    const bestClient = best.clientId?.trim() || ''
    if (candClient && candClient === bestClient && cand.clientSeq != null && best.clientSeq != null && cand.clientSeq !== best.clientSeq) {
      if (cand.clientSeq > best.clientSeq) best = cand
      continue
    }
    // 2. 按更新时间比较
    const candUpd = cand.updatedAt || 0
    const bestUpd = best.updatedAt || 0
    if (candUpd !== bestUpd) {
      if (candUpd > bestUpd) best = cand
      continue
    }
    // 3. 同毫秒兜底：非旧格式优先，其次较大序号
    const candLegacy = cand.legacyItemFormat ? 1 : 0
    const bestLegacy = best.legacyItemFormat ? 1 : 0
    if (candLegacy !== bestLegacy) {
      if (candLegacy < bestLegacy) best = cand
      continue
    }
    if ((cand.clientSeq || 0) > (best.clientSeq || 0)) {
      best = cand
    }
  }
  return best
}

async function runFlushOfflineProgressOnce(
  sendProgressApi: (item: OfflineProgressItem) => Promise<any>,
  filterBook?: { sourceId: string; bookUrl: string },
): Promise<number> {
  try {
    if (filterBook) {
      await waitForBookRegistrations(filterBook.sourceId, filterBook.bookUrl)
      await waitForBookSaves(filterBook.sourceId, filterBook.bookUrl)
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
      if (isOfflineProgressSupersededByConfirmed(item)) {
        await removeOfflineProgress(
          item.sourceId,
          item.bookUrl,
          item.expectedLocalFileSha256,
          item.eventId,
          item.expectedLocalParsedVersion,
        )
        continue
      }
      // 仅被尚未确认的内存进度取代时：跳过发送，但保留磁盘持久化兜底直到内存新进度真正确认（200/409）后再物理删除
      if (isItemSupersededByInMemoryEntry(item)) {
        continue
      }
      try {
        const res = await sendProgressApi(item)
        if (res === null) {
          continue
        }
        flushedCount++
        await confirmOfflineProgressSubmitted(item)
      } catch (err) {
        // 409 (如 local_file_version_mismatch) 代表服务端已替换或重解析版本，仅丢弃当前陈旧事件
        const status = (err as { status?: number } | null)?.status
        if (status === 409) {
          await confirmOfflineProgressSubmitted(item)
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
