/**
 * Offline Storage & Client-side Two-tier Cache Engine
 * Uses IndexedDB for rich structured offline chapter storage,
 * localStorage for bookshelf snapshots and offline reading progress queues.
 *
 * Offline Reading Progress Storage Contract:
 * - Production upgrade compatibility: idempotently migrates `main@b00c9d6`'s
 *   `legado_offline_progress_queue` array into canonical per-(book, version) slots
 *   without dropping entries if quota interrupts migration. Version-less legacy local
 *   records stay in their empty-version slot and never masquerade as versioned books.
 * - Canonical per-(book, version) slot: `legado_offline_progress_slot:<source>:<book>:<sha>:<parsed>`
 *   stores at most one latest pending item per book version (atomic single-key overwrite).
 * - Synchronous pagehide/exit fallback: `legado_offline_progress_exit:<exitId>` chained
 *   via fixed-width 18-char head pointer `legado_pe_h:<hash>` (0-byte delta overwrites,
 *   zero `localStorage.key()` scans on steady-state saves).
 * - Strict acyclic lock hierarchy:
 *   1. `withBookNetworkLock` (`legado-progress:<book>`) — outermost (network PUT, flush, promotion)
 *   2. `withBookStorageLock` (`legado-progress-reg:<book>`) — middle (short synchronous storage mutations)
 *   3. `withLegacyQueueLock` (`legado-progress-legacy-queue`) — innermost (only when legacy array exists)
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
const OFFLINE_PROGRESS_SLOT_PREFIX = 'legado_offline_progress_slot:'
const OFFLINE_PROGRESS_EXIT_PREFIX = 'legado_offline_progress_exit:'
const OFFLINE_PROGRESS_EXIT_HEAD_PREFIX = 'legado_pe_h:'
/** 跨标签页共享的按 `(book, version)` 确认水位键前缀（极简 JSON，仅在线/补发确认后尽力写入）。 */
const OFFLINE_PROGRESS_CONFIRM_WATERMARK_PREFIX = 'legado_pc_w:'
const CONFIRM_BROADCAST_CHANNEL = 'legado-progress-confirm-v1'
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

type SupersedeCutoff = {
  maxSeqByClientId: Map<string, number>
  pruneLegacy: boolean
  supersededEventIds?: ReadonlySet<string>
  extraSupersededEventIds?: ReadonlySet<string>
  confirmedClientId?: string | null
  unobservedCutoffAt?: number
}

type ConfirmedBookWatermark = {
  sha: string
  parsed: string
  pruneLegacy: boolean
  maxSeqByClientId: Map<string, number>
  /** 已成功删除但保留短期防护的有界前驱集合（上限 MAX_TRACKED_SUPERSEDED_IDS）。 */
  supersededEventIds: Set<string>
  /** 因清理阶段权限/配额中断尚未实际从磁盘删除的持久化前驱集合（无截断，实际删除后逐条回收）。 */
  pendingRemovalIds: Set<string>
  confirmedStartAt: number
  confirmedExitId?: string | null
  confirmedEventId?: string | null
  confirmedClientId?: string | null
  unobservedDiskWatermarkPossible: boolean
}

type InMemoryUnpersistedEntry = {
  item: OfflineProgressItem
  stamp?: ProgressClientStamp
  /** 预构建只读水位对象，O(1) 判断是否遮蔽旧槽位且无需每次遍历 extraWatermarks。 */
  cutoff?: SupersedeCutoff
  /** 仅保存仍有磁盘重放可能的已持久化前驱 ID（原地复用，绝不累积纯内存前驱）。 */
  supersededIds: Set<string>
  saveStartAt: number
  unobservedDiskWatermarkPossible: boolean
  /** 保存发起时读取到的跨标签页共享确认水位 nonce：`string` 为已观测值，`null` 为可读但尚无确认，`undefined` 为存储不可读。 */
  observedConfirmNonce?: string | null
}

type SharedConfirmedWatermark = {
  t: number
  n: string
  c?: string
  q?: number
  e?: string
  x?: string
}

type RemoteUnpersistedNotice = {
  originTabId: string
  eventId: string
  clientId?: string
  clientSeq?: number
  saveStartAt: number
  supersededIds: Set<string>
}

type BroadcastConfirmMessage =
  | {
      type: 'confirmed'
      originTabId: string
      slotKey: string
      watermark: SharedConfirmedWatermark
    }
  | {
      type: 'unpersisted'
      originTabId: string
      slotKey: string
      eventId: string
      clientId?: string
      clientSeq?: number
      saveStartAt: number
      supersededIds: string[]
    }
  | {
      type: 'unpersisted_cleared'
      originTabId: string
      slotKey: string
      eventId?: string
    }

type PendingSharedWatermarkEntry = {
  sourceId: string
  bookUrl: string
  normSha: string
  normParsed: string
  key: string
  ownHeadKey: string
  watermark: SharedConfirmedWatermark
}

/** 按 `(book, version)` 精确槽位键独立保存已确认水位，确保某版本 409 绝不抹掉另一版本的确认状态。 */
const lastConfirmedProgressByBookVersion = new Map<string, ConfirmedBookWatermark>()
const confirmedSlotKeysByBook = new Map<string, Set<string>>()
/** 同源活跃标签页间通过 BroadcastChannel 接收的跨标签页确认水位（不依赖 localStorage 配额或存储权限）。 */
const broadcastConfirmedBySlotKey = new Map<string, SharedConfirmedWatermark>()
/** 同源其他活跃标签页已登记但尚未落盘的纯内存进度通知（避免本页为旧退出记录分配更高序号）。 */
const remoteUnpersistedBySlotKey = new Map<string, RemoteUnpersistedNotice>()
/** 当 localStorage 完全满额且无可淘汰水位键时暂存待落盘的共享确认水位，待后续在目标书存储锁内按单调性核实后补写。 */
const pendingSharedWatermarkWrites = new Map<string, PendingSharedWatermarkEntry>()
let confirmBroadcastChannel: BroadcastChannel | null = null
let confirmBroadcastInitAttempted = false
/** 当 localStorage 不可写（禁用/满额）时，按 `(book, version)` 槽位键保留同页内存兜底进度。 */
const inMemoryUnpersistedByBookVersion = new Map<string, InMemoryUnpersistedEntry>()
/** 配额持续受限导致仅保留在 `exit:` 键中的记录，按 `exitId` 缓存稳定客户端序号，确保重试复用同一 `(clientId, clientSeq)`。 */
const inMemoryStampByExitId = new Map<string, ProgressClientStamp>()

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

// ---------------------------------------------------------------------------
// Offline Reading Progress Engine
// ---------------------------------------------------------------------------

export interface OfflineProgressItem {
  eventId?: string
  originExitId?: string
  /** 运行期标记：该条目直接来自未提升为主槽位的 `exit:` 退出兜底键（绝不视作基线旧数组条目）。 */
  fromExitRecord?: boolean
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

export type ProgressClientStamp = {
  clientId: string
  clientSeq: number
  extraWatermarks?: Array<{ clientId: string; clientSeq: number }>
}

export type OfflineProgressLookupHint = {
  sourceId: string
  bookUrl: string
  expectedLocalFileSha256?: string
  expectedLocalParsedVersion?: string
}

export type SyncExitWriteResult = {
  exitId: string | null
  prevExitId: string | null
  extraPrevExitIds?: string[]
  startAt: number
  observedConfirmNonce?: string | null
}

export type EnqueueOfflineOptions = {
  ownExitId?: string | null
  prevExitId?: string | null
  extraPrevExitIds?: readonly string[]
  saveStartAt?: number
  skipExitChainWalk?: boolean
  observedConfirmNonce?: string | null
}

export type PruneOfflineOptions = {
  saveStartAt?: number
  ownPersisted?: boolean
  ownExitPersisted?: boolean
  unobservedDiskWatermarkPossible?: boolean
}

type StoredExitProgress = {
  exitId: string
  originTabId: string
  createdAt: number
  /** 写下退出记录瞬间本地已观测到的本书客户端持久序号（0 表示尚无序号键），用于防止后续补发时给旧退出记录分配高于新登记进度的序号。 */
  obsSeq?: number
  observedSlotEventId?: string | null
  prevExitId?: string | null
  extraPrevExitIds?: string[]
  registrationSettled?: boolean
  item: OfflineProgressItem
}

/** 固定 18 字符宽度事件 ID，确保覆盖 `legado_pe_h:` 头指针时零字节增量。 */
function generateProgressEventId(seed?: number): string {
  const ts = Math.max(0, Math.floor(seed ?? Date.now())).toString(36).padStart(9, '0').slice(-9)
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0').slice(0, 8)
  return `${ts}-${rand}`
}

function stableHash64(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function isLocalBookRef(item: { sourceId: string; bookUrl: string }): boolean {
  return item.sourceId === 'loc_book' || item.bookUrl.startsWith('local://')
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

function progressExitHeadKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_EXIT_HEAD_PREFIX}${stableHash64(`${sourceId}\u0000${bookUrl}\u0000${normSha}\u0000${normParsed}`)}`
}

function progressConfirmWatermarkKey(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): string {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  return `${OFFLINE_PROGRESS_CONFIRM_WATERMARK_PREFIX}${stableHash64(`${sourceId}\u0000${bookUrl}\u0000${normSha}\u0000${normParsed}`)}`
}

function mergeSharedWatermarks(
  a: SharedConfirmedWatermark | null | undefined,
  b: SharedConfirmedWatermark | null | undefined,
): SharedConfirmedWatermark | null {
  if (!a) return b ?? null
  if (!b) return a
  if (a.t !== b.t) return a.t > b.t ? a : b
  if (a.c && b.c && a.c === b.c && a.q != null && b.q != null && a.q !== b.q) {
    return a.q > b.q ? a : b
  }
  if (a.q != null && b.q == null) return a
  if (b.q != null && a.q == null) return b
  return b
}

function shouldReplaceSharedWatermark(
  existing: SharedConfirmedWatermark | null | undefined,
  candidate: { t: number; c?: string; q?: number },
): boolean {
  if (!existing) return true
  const cleanClientId = candidate.c?.trim() || ''
  const cleanSeq = candidate.q != null && Number.isFinite(candidate.q) && candidate.q > 0 ? candidate.q : undefined
  const sameClient = Boolean(cleanClientId && existing.c && cleanClientId === existing.c)
  if (candidate.t < existing.t && !(sameClient && cleanSeq != null && (existing.q ?? 0) < cleanSeq)) {
    return false
  }
  if (candidate.t === existing.t) {
    if (cleanSeq == null && existing.q != null) return false
    if (sameClient && cleanSeq != null && existing.q != null && cleanSeq <= existing.q) return false
  }
  return true
}

function ensureConfirmBroadcastChannel(): BroadcastChannel | null {
  if (confirmBroadcastChannel) return confirmBroadcastChannel
  if (confirmBroadcastInitAttempted) return null
  confirmBroadcastInitAttempted = true
  if (typeof BroadcastChannel !== 'function') return null
  try {
    const ch = new BroadcastChannel(CONFIRM_BROADCAST_CHANNEL)
    // Node.js 环境下取消事件循环引用，避免常驻通道阻塞测试/脚本退出
    if (typeof (ch as unknown as { unref?: () => void }).unref === 'function') {
      ;(ch as unknown as { unref: () => void }).unref()
    }
    ch.onmessage = (ev: MessageEvent) => {
      const data = ev?.data as Partial<BroadcastConfirmMessage> | null
      if (!data || data.originTabId === currentTabId || typeof data.slotKey !== 'string') return
      if (data.type === 'confirmed') {
        if (
          !data.watermark ||
          typeof data.watermark.t !== 'number' ||
          !Number.isFinite(data.watermark.t) ||
          typeof data.watermark.n !== 'string' ||
          !data.watermark.n
        ) {
          return
        }
        const prev = broadcastConfirmedBySlotKey.get(data.slotKey)
        const merged = mergeSharedWatermarks(prev, data.watermark)
        if (merged) {
          broadcastConfirmedBySlotKey.set(data.slotKey, merged)
          const pending = pendingSharedWatermarkWrites.get(data.slotKey)
          if (pending && !shouldReplaceSharedWatermark(merged, pending.watermark)) {
            pendingSharedWatermarkWrites.delete(data.slotKey)
          }
          const remote = remoteUnpersistedBySlotKey.get(data.slotKey)
          if (remote) {
            const sameClientConfirmed = Boolean(
              remote.clientId && merged.c && remote.clientId === merged.c && remote.clientSeq != null && merged.q != null && remote.clientSeq <= merged.q,
            )
            if (sameClientConfirmed || merged.t >= remote.saveStartAt) {
              remoteUnpersistedBySlotKey.delete(data.slotKey)
            }
          }
        }
      } else if (data.type === 'unpersisted') {
        if (typeof data.eventId !== 'string' || typeof data.saveStartAt !== 'number') return
        const prev = remoteUnpersistedBySlotKey.get(data.slotKey)
        const supersededSet = new Set<string>(Array.isArray(data.supersededIds) ? data.supersededIds : [])
        if (!prev || data.saveStartAt >= prev.saveStartAt || (data.clientSeq ?? 0) >= (prev.clientSeq ?? 0)) {
          if (prev) {
            for (const sid of prev.supersededIds) supersededSet.add(sid)
          }
          remoteUnpersistedBySlotKey.set(data.slotKey, {
            originTabId: data.originTabId || '',
            eventId: data.eventId,
            clientId: data.clientId,
            clientSeq: data.clientSeq,
            saveStartAt: data.saveStartAt,
            supersededIds: supersededSet,
          })
        }
      } else if (data.type === 'unpersisted_cleared') {
        const prev = remoteUnpersistedBySlotKey.get(data.slotKey)
        if (prev && prev.originTabId === data.originTabId && (!data.eventId || prev.eventId === data.eventId)) {
          remoteUnpersistedBySlotKey.delete(data.slotKey)
        }
      }
    }
    confirmBroadcastChannel = ch
    return ch
  } catch {
    return null
  }
}

function broadcastUnpersistedNotice(
  slotKey: string,
  eventId: string,
  saveStartAt: number,
  supersededIds: Iterable<string>,
  stamp?: ProgressClientStamp,
): void {
  try {
    const ch = ensureConfirmBroadcastChannel()
    if (!ch) return
    const msg: BroadcastConfirmMessage = {
      type: 'unpersisted',
      originTabId: currentTabId,
      slotKey,
      eventId,
      ...(stamp?.clientId ? { clientId: stamp.clientId } : {}),
      ...(stamp?.clientSeq && stamp.clientSeq > 0 ? { clientSeq: stamp.clientSeq } : {}),
      saveStartAt,
      supersededIds: Array.from(supersededIds),
    }
    ch.postMessage(msg)
  } catch {
    // ignore broadcast errors
  }
}

function broadcastUnpersistedCleared(slotKey: string, eventId?: string): void {
  try {
    const ch = ensureConfirmBroadcastChannel()
    if (!ch) return
    const msg: BroadcastConfirmMessage = {
      type: 'unpersisted_cleared',
      originTabId: currentTabId,
      slotKey,
      ...(eventId ? { eventId } : {}),
    }
    ch.postMessage(msg)
  } catch {
    // ignore broadcast errors
  }
}

function isExitShadowedByRemoteUnpersisted(
  slotKey: string,
  exitRecord: StoredExitProgress,
  ancestorExitIds: ReadonlySet<string>,
  observedSlotEventIds: ReadonlySet<string>,
): boolean {
  const remote = remoteUnpersistedBySlotKey.get(slotKey)
  if (!remote) return false
  const exitStrictlyAfterRemote =
    observedSlotEventIds.has(remote.eventId) || ancestorExitIds.has(remote.eventId)
  if (exitStrictlyAfterRemote) return false
  if (remote.supersededIds.has(exitRecord.exitId)) return true
  if (remote.saveStartAt >= (exitRecord.item.updatedAt || 0)) return true
  return false
}

function serializeSharedWatermark(wm: SharedConfirmedWatermark, persistedClientId: string): string {
  const compact: SharedConfirmedWatermark = {
    t: wm.t,
    n: wm.n,
    ...(wm.c && wm.c !== persistedClientId ? { c: wm.c } : {}),
    ...(wm.q != null && wm.q > 0 ? { q: wm.q } : {}),
    ...(wm.e ? { e: wm.e } : {}),
    ...(wm.x && wm.x !== wm.e ? { x: wm.x } : {}),
  }
  return JSON.stringify(compact)
}

/**
 * 在所有书籍锁之外逐条获取目标书籍的 `withBookStorageLock`，重读磁盘与广播最新确认水位并复核单调性后补写待落盘共享水位；
 * 已被更新确认取代的待补写记录直接丢弃，绝不把旧确认覆盖回磁盘，也不产生跨书锁嵌套。
 */
async function flushPendingSharedWatermarks(): Promise<void> {
  if (pendingSharedWatermarkWrites.size === 0) return
  const snapshot = Array.from(pendingSharedWatermarkWrites.entries())
  for (const [slotKey, entry] of snapshot) {
    if (pendingSharedWatermarkWrites.get(slotKey) !== entry) continue
    await withBookStorageLock(entry.sourceId, entry.bookUrl, () => {
      if (pendingSharedWatermarkWrites.get(slotKey) !== entry) return
      let persistedClientId = ''
      try {
        persistedClientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
      } catch {
        return
      }
      const liveExisting = readSharedConfirmedWatermark(entry.sourceId, entry.bookUrl, entry.normSha, entry.normParsed)
      if (liveExisting === undefined) return
      if (!shouldReplaceSharedWatermark(liveExisting, entry.watermark)) {
        pendingSharedWatermarkWrites.delete(slotKey)
        return
      }
      const serialized = serializeSharedWatermark(entry.watermark, persistedClientId)
      if (tryWriteSharedWatermarkWithEviction(entry.key, serialized, entry.ownHeadKey)) {
        pendingSharedWatermarkWrites.delete(slotKey)
      }
    })
  }
}

/**
 * 在写入新的跨标签页共享确认水位遇到 QuotaExceededError 时，仅按最旧优先淘汰可重建的辅助键
 * （其他书籍的空闲头指针哨兵或最旧确认水位缓存），绝不触碰任何待同步进度槽位、退出记录或旧数组。
 */
function tryWriteSharedWatermarkWithEviction(
  targetKey: string,
  serialized: string,
  ownHeadKey: string,
): boolean {
  try {
    localStorage.setItem(targetKey, serialized)
    return true
  } catch {
    // fall through to evictable cache cleanup
  }
  const idleHeadKeys: string[] = []
  const otherWatermarks: Array<{ key: string; t: number }> = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || k === targetKey || k === ownHeadKey) continue
      if (k.startsWith(OFFLINE_PROGRESS_EXIT_HEAD_PREFIX)) {
        const v = localStorage.getItem(k)
        if (v === EXIT_HEAD_IDLE_SENTINEL) idleHeadKeys.push(k)
      } else if (k.startsWith(OFFLINE_PROGRESS_CONFIRM_WATERMARK_PREFIX)) {
        const v = localStorage.getItem(k)
        let t = 0
        if (v) {
          try {
            const parsed = JSON.parse(v) as Partial<SharedConfirmedWatermark>
            if (typeof parsed?.t === 'number' && Number.isFinite(parsed.t)) t = parsed.t
          } catch {
            // corrupted watermark -> evict first
          }
        }
        otherWatermarks.push({ key: k, t })
      }
    }
  } catch {
    return false
  }
  otherWatermarks.sort((a, b) => a.t - b.t)
  const candidates = [...idleHeadKeys, ...otherWatermarks.map((w) => w.key)]
  const maxEvictions = Math.min(candidates.length, 8)
  const evicted: Array<[string, string]> = []
  for (let i = 0; i < maxEvictions; i++) {
    try {
      const prevVal = localStorage.getItem(candidates[i])
      localStorage.removeItem(candidates[i])
      if (prevVal !== null) evicted.push([candidates[i], prevVal])
      localStorage.setItem(targetKey, serialized)
      return true
    } catch {
      // continue evicting next oldest cache key
    }
  }
  for (let i = evicted.length - 1; i >= 0; i--) {
    try {
      localStorage.setItem(evicted[i][0], evicted[i][1])
    } catch {
      // ignore restore failure
    }
  }
  return false
}

/**
 * 读取跨标签页共享的按 `(book, version)` 确认水位（合并 localStorage 与 BroadcastChannel）：
 * - 返回对象：成功读到其他或本标签页已确认水位；
 * - 返回 `null`：存储可读且尚无确认记录；
 * - 返回 `undefined`：存储不可读且无广播水位（如 `SecurityError`）。
 */
function readSharedConfirmedWatermark(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): SharedConfirmedWatermark | null | undefined {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  const broadcastWm = broadcastConfirmedBySlotKey.get(slotKey) ?? null
  const key = progressConfirmWatermarkKey(sourceId, bookUrl, normSha, normParsed)
  let raw: string | null = null
  try {
    raw = localStorage.getItem(key)
  } catch {
    return broadcastWm ?? undefined
  }
  if (!raw) return broadcastWm
  try {
    const parsed = JSON.parse(raw) as Partial<SharedConfirmedWatermark>
    if (!parsed || typeof parsed.t !== 'number' || !Number.isFinite(parsed.t) || typeof parsed.n !== 'string' || !parsed.n) {
      return broadcastWm
    }
    let clientId = typeof parsed.c === 'string' && parsed.c.trim().length > 0 ? parsed.c.trim() : undefined
    if (!clientId && typeof parsed.q === 'number' && Number.isFinite(parsed.q) && parsed.q > 0) {
      try {
        const persistedId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim()
        if (persistedId) clientId = persistedId
      } catch {
        // ignore
      }
    }
    const diskWm: SharedConfirmedWatermark = {
      t: parsed.t,
      n: parsed.n,
      ...(clientId ? { c: clientId } : {}),
      ...(typeof parsed.q === 'number' && Number.isFinite(parsed.q) && parsed.q > 0 ? { q: parsed.q } : {}),
      ...(typeof parsed.e === 'string' && parsed.e.length > 0 ? { e: parsed.e } : {}),
      ...(typeof parsed.x === 'string' && parsed.x.length > 0 ? { x: parsed.x } : {}),
    }
    return mergeSharedWatermarks(diskWm, broadcastWm)
  } catch {
    return broadcastWm
  }
}

function writeSharedConfirmedWatermarkLocked(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
  confirmedStartAt: number,
  clientId?: string | null,
  clientSeq?: number | null,
  confirmedEventId?: string | null,
  confirmedExitId?: string | null,
): void {
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  const key = progressConfirmWatermarkKey(sourceId, bookUrl, normSha, normParsed)
  const ownHeadKey = progressExitHeadKey(sourceId, bookUrl, normSha, normParsed)
  const existing = readSharedConfirmedWatermark(sourceId, bookUrl, normSha, normParsed)
  const cleanClientId = clientId?.trim() || ''
  const cleanSeq = clientSeq != null && Number.isFinite(clientSeq) && clientSeq > 0 ? clientSeq : undefined
  if (!shouldReplaceSharedWatermark(existing, { t: confirmedStartAt, c: cleanClientId || undefined, q: cleanSeq })) {
    const pending = pendingSharedWatermarkWrites.get(slotKey)
    if (pending && existing && !shouldReplaceSharedWatermark(existing, pending.watermark)) {
      pendingSharedWatermarkWrites.delete(slotKey)
    }
    return
  }
  const nonce = Math.random().toString(36).slice(2, 10).padEnd(8, '0').slice(0, 8)
  const cleanEventId = confirmedEventId?.trim() || undefined
  const cleanExitId = confirmedExitId?.trim() || undefined
  const fullWatermark: SharedConfirmedWatermark = {
    t: existing ? Math.max(confirmedStartAt, existing.t) : confirmedStartAt,
    n: nonce,
    ...(cleanClientId ? { c: cleanClientId } : {}),
    ...(cleanSeq != null ? { q: cleanSeq } : {}),
    ...(cleanEventId ? { e: cleanEventId } : {}),
    ...(cleanExitId && cleanExitId !== cleanEventId ? { x: cleanExitId } : {}),
  }
  const remote = remoteUnpersistedBySlotKey.get(slotKey)
  if (remote) {
    const sameClientConfirmed = Boolean(
      remote.clientId && cleanClientId && remote.clientId === cleanClientId && remote.clientSeq != null && cleanSeq != null && remote.clientSeq <= cleanSeq,
    )
    if (sameClientConfirmed || fullWatermark.t >= remote.saveStartAt) {
      remoteUnpersistedBySlotKey.delete(slotKey)
    }
  }
  // 1. 零存储开销：立即通过 BroadcastChannel 通知同源活跃标签页（配额满额或存储禁用时同样生效）
  try {
    const ch = ensureConfirmBroadcastChannel()
    if (ch) {
      const msg: BroadcastConfirmMessage = {
        type: 'confirmed',
        originTabId: currentTabId,
        slotKey,
        watermark: fullWatermark,
      }
      ch.postMessage(msg)
    }
  } catch {
    // ignore broadcast errors
  }
  // 2. 持久化写入共享确认水位；配额紧张时先淘汰其他书籍的旧确认缓存/空闲头指针，仍失败则登记待补写（跨书补写统一在锁外执行）
  let persistedClientId = ''
  try {
    persistedClientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
  } catch {
    pendingSharedWatermarkWrites.set(slotKey, { sourceId, bookUrl, normSha, normParsed, key, ownHeadKey, watermark: fullWatermark })
    return
  }
  const serialized = serializeSharedWatermark(fullWatermark, persistedClientId)
  if (tryWriteSharedWatermarkWithEviction(key, serialized, ownHeadKey)) {
    pendingSharedWatermarkWrites.delete(slotKey)
  } else {
    pendingSharedWatermarkWrites.set(slotKey, { sourceId, bookUrl, normSha, normParsed, key, ownHeadKey, watermark: fullWatermark })
  }
}

/** 枚举本书当前版本及本地书无版本遗留主槽位键（最多 4 个 O(1) 确定性键）。 */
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

function setConfirmedWatermark(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
  watermark: ConfirmedBookWatermark,
): void {
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  const bookKey = progressBookKey(sourceId, bookUrl)
  lastConfirmedProgressByBookVersion.set(slotKey, watermark)
  let keys = confirmedSlotKeysByBook.get(bookKey)
  if (!keys) {
    keys = new Set<string>()
    confirmedSlotKeysByBook.set(bookKey, keys)
  }
  keys.add(slotKey)
}

function getConfirmedWatermarksForItem(item: {
  sourceId: string
  bookUrl: string
  expectedLocalFileSha256?: string
  expectedLocalParsedVersion?: string
}): ConfirmedBookWatermark[] {
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const exactKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
  const exact = lastConfirmedProgressByBookVersion.get(exactKey)
  if (!isLocalBookRef(item) || (normSha !== '' && normParsed !== '')) {
    return exact ? [exact] : []
  }
  const bookKeys = confirmedSlotKeysByBook.get(progressBookKey(item.sourceId, item.bookUrl))
  if (!bookKeys || bookKeys.size === 0) return exact ? [exact] : []
  const result: ConfirmedBookWatermark[] = []
  if (exact) result.push(exact)
  for (const k of bookKeys) {
    if (k === exactKey) continue
    const wm = lastConfirmedProgressByBookVersion.get(k)
    if (wm && (wm.sha !== '' || wm.parsed !== '')) result.push(wm)
  }
  return result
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

function markPendingRemovalCleaned(
  sourceId: string,
  bookUrl: string,
  id: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): void {
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const exactKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  const exact = lastConfirmedProgressByBookVersion.get(exactKey)
  if (exact?.pendingRemovalIds.delete(id)) {
    addBoundedSupersededId(exact.supersededEventIds, id)
  }
  if (!isLocalBookRef({ sourceId, bookUrl }) || (normSha !== '' && normParsed !== '')) {
    return
  }
  const bookKeys = confirmedSlotKeysByBook.get(progressBookKey(sourceId, bookUrl))
  if (!bookKeys) return
  for (const k of bookKeys) {
    if (k === exactKey) continue
    const confirmed = lastConfirmedProgressByBookVersion.get(k)
    if (confirmed?.pendingRemovalIds.delete(id)) {
      addBoundedSupersededId(confirmed.supersededEventIds, id)
    }
  }
}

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
    if (cur && cur !== EXIT_HEAD_IDLE_SENTINEL && cleanedIds.has(cur)) {
      try {
        localStorage.setItem(headKey, EXIT_HEAD_IDLE_SENTINEL)
      } catch {
        localStorage.removeItem(headKey)
      }
    }
  } catch {
    // ignore
  }
}

/**
 * 在按书短期登记锁内分配客户端标识与严格递增序号（不等待网络请求）：
 * - 当 localStorage 可写时，跨标签页共享 `clientId` 与每书单调递增 `clientSeq`，并附带曾用临时客户端及已观测外部客户端水位；
 * - 当 localStorage 不可写/不可读时，切换至会话独立的 `ephemeralClientId` 与内存计数器，并附带本页已观测到的所有持久水位。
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
    // 常规保存按偶数步进分配严格递增序号，为历史退出记录在后续已产生新序号时保留 `(obsSeq, liveSeq)` 之间的奇数补发槽
    const rawNext = Math.max(knownPersistedSeq + 2, prevEphemeralSeq + 2, timeBase)
    const nextSeq = rawNext % 2 === 0 ? rawNext : rawNext + 1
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

// ---------------------------------------------------------------------------
// Baseline `main@b00c9d6` Legacy Array (`legado_offline_progress_queue`) Support
// ---------------------------------------------------------------------------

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
  return `legacy:${stableHash64(fingerprint)}`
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

/**
 * 在全局旧数组互斥锁（最内层，仅当旧数组键实际存在时才获取）下过滤旧数组，
 * 显式返回清理结果，并在仅回写失败时精确上报未能删除的旧数组条目 ID。
 */
async function removeLegacyQueueMatching(
  predicate: (item: OfflineProgressItem) => boolean,
  failedIdsOut?: Set<string>,
): Promise<{ ok: boolean; readFailed: boolean }> {
  let hasLegacy = false
  try {
    hasLegacy = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null
  } catch {
    return { ok: false, readFailed: true }
  }
  if (!hasLegacy) return { ok: true, readFailed: false }
  return withLegacyQueueLock(() => {
    let rawText: string | null = null
    try {
      rawText = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY)
    } catch {
      return { ok: false, readFailed: true }
    }
    if (!rawText) return { ok: true, readFailed: false }
    let rawItems: OfflineProgressItem[]
    try {
      const parsed = JSON.parse(rawText)
      if (!Array.isArray(parsed)) return { ok: true, readFailed: false }
      rawItems = (parsed as OfflineProgressItem[]).filter(
        (item) => item && typeof item.sourceId === 'string' && typeof item.bookUrl === 'string',
      )
    } catch {
      return { ok: true, readFailed: false }
    }
    if (rawItems.length === 0) return { ok: true, readFailed: false }
    const remaining: OfflineProgressItem[] = []
    const matchedItems: OfflineProgressItem[] = []
    for (const raw of rawItems) {
      const withStableId: OfflineProgressItem = {
        ...raw,
        eventId: stableLegacyEventId(raw),
      }
      if (predicate(withStableId)) {
        matchedItems.push(withStableId)
      } else {
        remaining.push(raw)
      }
    }
    if (matchedItems.length === 0) return { ok: true, readFailed: false }
    try {
      if (remaining.length === 0) {
        localStorage.removeItem(OFFLINE_PROGRESS_QUEUE_KEY)
      } else {
        localStorage.setItem(OFFLINE_PROGRESS_QUEUE_KEY, JSON.stringify(remaining))
      }
      for (const cleaned of matchedItems) {
        if (cleaned.eventId) {
          markPendingRemovalCleaned(
            cleaned.sourceId,
            cleaned.bookUrl,
            cleaned.eventId,
            cleaned.expectedLocalFileSha256,
            cleaned.expectedLocalParsedVersion,
          )
        }
      }
      return { ok: true, readFailed: false }
    } catch {
      if (failedIdsOut) {
        for (const failed of matchedItems) {
          if (failed.eventId) failedIdsOut.add(failed.eventId)
        }
      }
      return { ok: false, readFailed: false }
    }
  })
}

/**
 * 幂等迁移 `main@b00c9d6` 遗留的 `legado_offline_progress_queue` 数组至标准 per-(book, version) 槽位：
 * - 锁外快照仅用于确定候选书目，实际迁移严格在 `withBookStorageLock` → `withLegacyQueueLock` 内重新核实旧数组仍含该事件 ID；
 * - 若已被其他标签页清除或已被已确认水位淘汰，绝不复活写入槽位；
 * - 仅当槽位成功写入（或已存在新版槽位/已确认淘汰）后才从旧数组移除该条，配额中断时安全保留待下次重试；
 * - 无版本本地书记录留在 `(sha="", parsed="")` 槽位，绝不冒充新版本地书。
 */
async function migrateLegacyQueueIfPresent(filterBook?: { sourceId: string; bookUrl: string }): Promise<void> {
  const snapshot = readUnmigratedLegacyQueue()
  if (snapshot.length === 0) return
  for (const legacyItem of snapshot) {
    if (filterBook && (legacyItem.sourceId !== filterBook.sourceId || legacyItem.bookUrl !== filterBook.bookUrl)) {
      continue
    }
    const normSha = legacyItem.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = legacyItem.expectedLocalParsedVersion?.trim() || ''
    const slotKey = progressSlotKey(legacyItem.sourceId, legacyItem.bookUrl, normSha, normParsed)
    await withBookStorageLock(legacyItem.sourceId, legacyItem.bookUrl, async () => {
      await withLegacyQueueLock(() => {
        let rawText: string | null = null
        try {
          rawText = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY)
        } catch {
          return
        }
        if (!rawText) return
        let rawItems: OfflineProgressItem[]
        try {
          const parsed = JSON.parse(rawText)
          if (!Array.isArray(parsed)) return
          rawItems = (parsed as OfflineProgressItem[]).filter(
            (item) => item && typeof item.sourceId === 'string' && typeof item.bookUrl === 'string',
          )
        } catch {
          return
        }
        let matchedRaw: OfflineProgressItem | null = null
        const remaining: OfflineProgressItem[] = []
        for (const raw of rawItems) {
          const stableId = stableLegacyEventId(raw)
          if (
            !matchedRaw &&
            stableId === legacyItem.eventId &&
            raw.sourceId === legacyItem.sourceId &&
            raw.bookUrl === legacyItem.bookUrl
          ) {
            matchedRaw = raw
          } else {
            remaining.push(raw)
          }
        }
        // 已被另一标签页保存/确认并清除：绝不将过期快照复活写回主槽位
        if (!matchedRaw) return

        const liveLegacyItem: OfflineProgressItem = {
          ...matchedRaw,
          eventId: legacyItem.eventId,
        }
        let migratedOrSuperseded = false
        if (isOfflineProgressSupersededByConfirmed(liveLegacyItem)) {
          migratedOrSuperseded = true
        } else {
          try {
            const existingRaw = localStorage.getItem(slotKey)
            if (existingRaw) {
              const existing = JSON.parse(existingRaw) as OfflineProgressItem
              if (existing && (existing.clientSeq != null || (existing.updatedAt || 0) >= (liveLegacyItem.updatedAt || 0))) {
                migratedOrSuperseded = true
              }
            }
            if (!migratedOrSuperseded) {
              localStorage.setItem(slotKey, JSON.stringify(liveLegacyItem))
              migratedOrSuperseded = true
            }
          } catch {
            // Quota or permission failure: keep item safely in legacy array for retry
            migratedOrSuperseded = false
          }
        }
        if (migratedOrSuperseded) {
          try {
            if (remaining.length === 0) {
              localStorage.removeItem(OFFLINE_PROGRESS_QUEUE_KEY)
            } else {
              localStorage.setItem(OFFLINE_PROGRESS_QUEUE_KEY, JSON.stringify(remaining))
            }
            if (liveLegacyItem.eventId) {
              markPendingRemovalCleaned(
                liveLegacyItem.sourceId,
                liveLegacyItem.bookUrl,
                liveLegacyItem.eventId,
                normSha,
                normParsed,
              )
            }
          } catch {
            // ignore legacy array cleanup failure; slot already holds liveLegacyItem
          }
        }
      })
    })
  }
}

// ---------------------------------------------------------------------------
// Unified Supersede & Watermark Rules
// ---------------------------------------------------------------------------

function makeCutoffFromStamp(stamp?: ProgressClientStamp, supersededEventIds?: Iterable<string>): SupersedeCutoff | undefined {
  if (!stamp && !supersededEventIds) return undefined
  const map = new Map<string, number>()
  if (stamp) {
    if (stamp.clientId && stamp.clientSeq > 0) {
      map.set(stamp.clientId, stamp.clientSeq)
    }
    if (stamp.extraWatermarks) {
      for (const wm of stamp.extraWatermarks) {
        if (wm.clientId && wm.clientSeq > 0) {
          const prev = map.get(wm.clientId) ?? 0
          if (wm.clientSeq > prev) map.set(wm.clientId, wm.clientSeq)
        }
      }
    }
  }
  const idSet = supersededEventIds
    ? (supersededEventIds instanceof Set ? supersededEventIds : new Set(supersededEventIds))
    : undefined
  return { maxSeqByClientId: map, pruneLegacy: true, supersededEventIds: idSet }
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
    // 仅对基线旧数组条目适用 pruneLegacy；当前格式退出兜底记录有专属因果/时间判定，绝不落入旧数组淘汰分支
    if (existing.fromExitRecord || existing.originExitId) return false
    return cutoff.pruneLegacy
  }
  const clientWatermark = cutoff.maxSeqByClientId.get(existingClientId)
  if (clientWatermark !== undefined && existingSeq <= clientWatermark) {
    return true
  }
  // 当确认/内存保存因存储不可读或临时客户端未能观测磁盘水位时，严格早于发起时间的其他客户端旧槽位应被淘汰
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

function isInMemoryEntrySupersededBySharedConfirm(memEntry: InMemoryUnpersistedEntry): boolean {
  const item = memEntry.item
  const shared = readSharedConfirmedWatermark(
    item.sourceId,
    item.bookUrl,
    item.expectedLocalFileSha256,
    item.expectedLocalParsedVersion,
  )
  if (!shared) return false
  // 1. 同客户端且双方均持有有效序号时，直接由单调序号完成双向判定（更高序号绝不被同客户端慢旧确认误删）
  if (
    item.clientId &&
    shared.c &&
    item.clientId === shared.c &&
    item.clientSeq != null &&
    shared.q != null
  ) {
    return item.clientSeq <= shared.q
  }
  // 2. 跨客户端时，若本条内存进度创建时已因果观测到该客户端 >= shared.q 的序号（例如慢旧 PUT 后返回），则明确新于 shared
  if (shared.c && shared.q != null) {
    const knownSeq = memEntry.cutoff?.maxSeqByClientId.get(shared.c)
    if (knownSeq !== undefined && knownSeq >= shared.q) {
      return false
    }
  }
  // 3. 任意标签页对同一 (book, version) 完成了时间严格更晚的确认
  if (shared.t > memEntry.saveStartAt) {
    return true
  }
  // 4. 严格同毫秒内：若发起时因存储不可读缺乏观测（undefined），或已观测的共享确认 nonce 发生变化，避免盲目重放覆盖已确认进度
  if (shared.t === memEntry.saveStartAt) {
    if (memEntry.observedConfirmNonce === undefined) return true
    if (shared.n !== memEntry.observedConfirmNonce) return true
  }
  return false
}

/**
 * 判断纯内存未落盘进度是否已被同版本磁盘主槽位中另一标签页的更新进度超越（避免旧内存进度抢在较新持久化槽位前提交）。
 */
export function isInMemoryEntrySupersededByPersistedSlot(item: OfflineProgressItem): boolean {
  if (!item.eventId) return false
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
  const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
  if (!memEntry || memEntry.item.eventId !== item.eventId) return false
  try {
    const slotRaw = localStorage.getItem(slotKey)
    if (!slotRaw) return false
    const slotItem = JSON.parse(slotRaw) as OfflineProgressItem
    if (!slotItem || slotItem.eventId === item.eventId) return false
    if (memEntry.cutoff && shouldSupersedeExistingItem(slotItem, item.sourceId, item.bookUrl, normSha, normParsed, memEntry.cutoff)) {
      return false
    }
    if (
      slotItem.clientId &&
      slotItem.clientId === item.clientId &&
      slotItem.clientSeq != null &&
      item.clientSeq != null &&
      slotItem.clientSeq > item.clientSeq
    ) {
      return true
    }
    if ((slotItem.updatedAt || 0) > memEntry.saveStartAt) {
      return true
    }
  } catch {
    // ignore storage read errors
  }
  return false
}

export function isOfflineProgressSupersededByConfirmed(item: OfflineProgressItem): boolean {
  const watermarks = getConfirmedWatermarksForItem(item)
  for (const confirmed of watermarks) {
    if (
      shouldSupersedeExistingItem(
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
    ) {
      return true
    }
  }
  const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = item.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
  const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
  if (memEntry && item.eventId && memEntry.item.eventId === item.eventId) {
    if (isInMemoryEntrySupersededBySharedConfirm(memEntry)) {
      return true
    }
  }
  const shared = readSharedConfirmedWatermark(item.sourceId, item.bookUrl, normSha, normParsed)
  if (shared) {
    const itemClientId = item.clientId?.trim() || ''
    const itemSeq = item.clientSeq
    if (itemClientId && itemSeq != null && shared.c && shared.q != null && itemClientId === shared.c && itemSeq <= shared.q) {
      return true
    }
    // 无 clientId/clientSeq 的基线旧数组条目，若严格早于其他标签页同版本确认时间，同样应淘汰（排除当前格式退出记录）
    if ((!itemClientId || itemSeq == null) && !item.fromExitRecord && !item.originExitId && (item.updatedAt || 0) < shared.t) {
      return true
    }
  }
  return false
}

export function isOfflineProgressSupersededInMemory(item: OfflineProgressItem): boolean {
  return isItemSupersededByInMemoryEntry(item) || isOfflineProgressSupersededByConfirmed(item)
}

function isExitRecordSupersededByConfirmed(item: OfflineProgressItem, exitId: string): boolean {
  const watermarks = getConfirmedWatermarksForItem(item)
  for (const confirmed of watermarks) {
    if (confirmed.pendingRemovalIds.has(exitId) || confirmed.supersededEventIds.has(exitId)) {
      return true
    }
  }
  return false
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

// ---------------------------------------------------------------------------
// Synchronous Exit Fallback (`pagehide` / `visibilitychange`) & O(N) Winner Selection
// ---------------------------------------------------------------------------

function scanUnlinkedExitIdsForBook(
  sourceId: string,
  bookUrl: string,
  normSha: string,
  normParsed: string,
): { prevExitId: string | null; extraPrevExitIds?: string[] } {
  const unlinked: Array<{ exitId: string; createdAt: number }> = []
  try {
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
 * - 每条退出记录写入独立键 `legado_offline_progress_exit:<exitId>`，通过等长 18 字符头指针 `legado_pe_h:<hash>` 构成 O(1) 因果链表；
 * - 常规保存（头指针为 18 字符空闲哨兵或活跃 exitId）执行 0 次 `localStorage.key()` 扫描；
 * - 仅在头指针未初始化（首次保存或上次头指针写失败）时做一次孤立记录补链。
 */
export function writeSyncExitProgress(progress: OfflineProgressItem): SyncExitWriteResult {
  ensureConfirmBroadcastChannel()
  const startAt = Date.now()
  const exitId = generateProgressEventId(startAt)
  const normSha = progress.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = progress.expectedLocalParsedVersion?.trim() || ''
  const headKey = progressExitHeadKey(progress.sourceId, progress.bookUrl, normSha, normParsed)
  const sharedAtStart = readSharedConfirmedWatermark(progress.sourceId, progress.bookUrl, normSha, normParsed)
  const observedConfirmNonce: string | null | undefined =
    sharedAtStart === undefined ? undefined : (sharedAtStart?.n ?? null)
  let observedSlotEventId: string | null = null
  let observedClientSeq: number | undefined
  let prevExitId: string | null = null
  let extraPrevExitIds: string[] | undefined
  let scannedUnlinked = false
  try {
    const seqKey = `${PROGRESS_CLIENT_SEQ_PREFIX}${progressBookKey(progress.sourceId, progress.bookUrl)}`
    const rawSeq = Number.parseInt(localStorage.getItem(seqKey) || '0', 10)
    observedClientSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? rawSeq : 0
    const slotKey = progressSlotKey(progress.sourceId, progress.bookUrl, normSha, normParsed)
    const slotRaw = localStorage.getItem(slotKey)
    if (slotRaw) {
      const slotParsed = JSON.parse(slotRaw) as OfflineProgressItem
      observePersistedClientWatermark(slotParsed)
      if (typeof slotParsed?.eventId === 'string' && slotParsed.eventId.length > 0) {
        observedSlotEventId = slotParsed.eventId
      }
    }
    const headRaw = localStorage.getItem(headKey)
    if (headRaw === EXIT_HEAD_IDLE_SENTINEL) {
      prevExitId = null
    } else if (headRaw && headRaw.trim().length > 0) {
      prevExitId = headRaw.trim()
    } else if (localStorage.length > 0) {
      scannedUnlinked = true
      const scanned = scanUnlinkedExitIdsForBook(progress.sourceId, progress.bookUrl, normSha, normParsed)
      prevExitId = scanned.prevExitId
      extraPrevExitIds = scanned.extraPrevExitIds
    }
  } catch {
    // ignore
  }
  const payload: StoredExitProgress = {
    exitId,
    originTabId: currentTabId,
    createdAt: startAt,
    ...(observedClientSeq !== undefined ? { obsSeq: observedClientSeq } : {}),
    observedSlotEventId,
    prevExitId,
    ...(extraPrevExitIds ? { extraPrevExitIds } : {}),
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
    return { exitId, prevExitId, extraPrevExitIds, startAt, observedConfirmNonce }
  } catch {
    if (!scannedUnlinked) {
      const scanned = scanUnlinkedExitIdsForBook(progress.sourceId, progress.bookUrl, normSha, normParsed)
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
    return { exitId: null, prevExitId, extraPrevExitIds, startAt, observedConfirmNonce }
  }
}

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

type CausalExitWinnerResult = {
  winner: { key: string; record: StoredExitProgress }
  ancestorExitIds: Set<string>
  observedSlotEventIds: Set<string>
}

/** 严格 O(N) 线性因果胜者选择（由 `promoteOrphanedExitProgress` 与 `getPendingLocalProgressForBook` 共用）。 */
function selectCausalExitWinner(
  entries: Array<{ key: string; record: StoredExitProgress }>,
): CausalExitWinnerResult {
  const byExitId = new Map<string, { key: string; record: StoredExitProgress }>()
  const hasSuccessor = new Set<string>()
  for (const entry of entries) {
    byExitId.set(entry.record.exitId, entry)
    if (entry.record.prevExitId) hasSuccessor.add(entry.record.prevExitId)
    if (entry.record.extraPrevExitIds) {
      for (const pid of entry.record.extraPrevExitIds) {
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
    if (cur.extraPrevExitIds) {
      for (const pid of cur.extraPrevExitIds) {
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
): boolean {
  const item = winner.record.item
  const createdAt = winner.record.createdAt || 0
  const watermarks = getConfirmedWatermarksForItem(item)
  for (const confirmed of watermarks) {
    if (
      confirmed.pendingRemovalIds.has(winner.record.exitId) ||
      confirmed.supersededEventIds.has(winner.record.exitId) ||
      confirmed.confirmedExitId === winner.record.exitId ||
      confirmed.confirmedEventId === winner.record.exitId
    ) {
      return true
    }
    const strictlyAfterConfirmed =
      (confirmed.confirmedEventId != null && observedSlotEventIds.has(confirmed.confirmedEventId)) ||
      (confirmed.confirmedExitId != null && ancestorExitIds.has(confirmed.confirmedExitId))
    if (strictlyAfterConfirmed) continue
    if (createdAt < confirmed.confirmedStartAt) return true
  }
  const shared = readSharedConfirmedWatermark(
    item.sourceId,
    item.bookUrl,
    item.expectedLocalFileSha256,
    item.expectedLocalParsedVersion,
  )
  if (shared) {
    // 识别退出记录本身就是已确认事件（避免同步写入后因登记期间存储不可读而残留的自身退出键被新标签页重放）
    if (
      (shared.x != null && winner.record.exitId === shared.x) ||
      (shared.e != null && winner.record.exitId === shared.e)
    ) {
      return true
    }
    const strictlyAfterShared =
      (shared.e != null && (observedSlotEventIds.has(shared.e) || ancestorExitIds.has(shared.e))) ||
      (shared.x != null && ancestorExitIds.has(shared.x))
    if (!strictlyAfterShared && createdAt < shared.t) {
      return true
    }
  }
  return false
}

/**
 * 在 `withBookStorageLock` 内为当前格式退出记录分配客户端序号：
 * - 若写下退出记录之后本书持久序号已推进（例如另一标签页在满额时已登记了纯内存回翻），
 *   则分配严格夹在 `(obsSeq, liveSeq)` 之间的奇数序号，既高于此前已确认序号，又绝不抢占后续更新的更高序号。
 */
function allocateExitRecordStampLocked(
  sourceId: string,
  bookUrl: string,
  exitRecord: StoredExitProgress,
): ProgressClientStamp {
  const cached = inMemoryStampByExitId.get(exitRecord.exitId)
  if (cached) return cached
  const bookKey = progressBookKey(sourceId, bookUrl)
  const seqKey = `${PROGRESS_CLIENT_SEQ_PREFIX}${bookKey}`
  try {
    const persistedClientId = localStorage.getItem(PROGRESS_CLIENT_ID_KEY)?.trim() || ''
    const rawLiveSeq = Number.parseInt(localStorage.getItem(seqKey) || '0', 10)
    const liveSeq = Number.isFinite(rawLiveSeq) && rawLiveSeq > 0 ? rawLiveSeq : 0
    const obsSeq =
      typeof exitRecord.obsSeq === 'number' && Number.isFinite(exitRecord.obsSeq) && exitRecord.obsSeq >= 0
        ? exitRecord.obsSeq
        : undefined
    if (persistedClientId && obsSeq !== undefined && liveSeq > obsSeq) {
      const boundedSeq = obsSeq + 1
      if (boundedSeq < liveSeq) {
        const stamp: ProgressClientStamp = { clientId: persistedClientId, clientSeq: boundedSeq }
        inMemoryStampByExitId.set(exitRecord.exitId, stamp)
        return stamp
      }
    }
  } catch {
    // fall back to standard allocation
  }
  const allocated = nextProgressClientStamp(sourceId, bookUrl)
  inMemoryStampByExitId.set(exitRecord.exitId, allocated)
  return allocated
}

/**
 * 批量提升孤立或配额受限保留的 `exit:` 同步记录（严格 O(N) 线性复杂度）：
 * - 单次扫描收集所有退出记录并按 `(book, version)` 分组，每组仅按 `withBookNetworkLock` → `withBookStorageLock` 加锁一次；
 * - 统一比对已确认水位、未确认内存新进度及当前主槽位，选出唯一因果胜者提升一次，其余旧退出记录各删一次。
 */
async function promoteOrphanedExitProgress(filterBook?: { sourceId: string; bookUrl: string }): Promise<void> {
  const grouped = new Map<string, Array<{ key: string; record: StoredExitProgress }>>()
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

  for (const groupEntries of grouped.values()) {
    const sampleItem = groupEntries[0].record.item
    const { sourceId, bookUrl, expectedLocalFileSha256, expectedLocalParsedVersion } = sampleItem
    const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = expectedLocalParsedVersion?.trim() || ''

    await withBookNetworkLock(sourceId, bookUrl, async () => {
      await withBookStorageLock(sourceId, bookUrl, async () => {
        try {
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
            if (isExitRecordSupersededByConfirmed(latestRecord.item, latestRecord.exitId)) {
              localStorage.removeItem(entry.key)
              inMemoryStampByExitId.delete(latestRecord.exitId)
              markPendingRemovalCleaned(sourceId, bookUrl, latestRecord.exitId, normSha, normParsed)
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
              localStorage.removeItem(entry.key)
              inMemoryStampByExitId.delete(entry.record.exitId)
              markPendingRemovalCleaned(sourceId, bookUrl, entry.record.exitId, normSha, normParsed)
              cleanedExitIds.add(entry.record.exitId)
            }
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
          }

          if (isExitWinnerSupersededByConfirmed(winner, ancestorExitIds, observedSlotEventIds)) {
            discardGroupLocked()
            return
          }

          const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
          // 同版本存在本页或其他活跃标签页未确认的纯内存新进度时：跳过提升且保留磁盘退出兜底直至新进度真正确认（200/409）
          if (isExitShadowedByRemoteUnpersisted(slotKey, winner.record, ancestorExitIds, observedSlotEventIds)) {
            return
          }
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
            const exitStrictlyAfterSlot =
              (existing.eventId != null && observedSlotEventIds.has(existing.eventId)) ||
              (existing.originExitId != null && ancestorExitIds.has(existing.originExitId))
            if (!exitStrictlyAfterSlot && (existing.updatedAt || 0) >= (winner.record.item.updatedAt || 0)) {
              discardGroupLocked()
              return
            }
          }

          const stamp = allocateExitRecordStampLocked(sourceId, bookUrl, winner.record)
          const promoted: OfflineProgressItem = {
            ...winner.record.item,
            eventId: winner.record.exitId,
            originExitId: winner.record.exitId,
            clientId: stamp.clientId,
            clientSeq: stamp.clientSeq,
          }
          const result = await enqueueOfflineProgressLocked(promoted, stamp, {
            ownExitId: winner.record.exitId,
            saveStartAt: winner.record.createdAt,
            skipExitChainWalk: true,
          })
          if (result.persisted) {
            inMemoryStampByExitId.delete(winner.record.exitId)
            cleanedExitIds.add(winner.record.exitId)
            for (const entry of liveEntries) {
              if (entry.key === winner.key && entry.record.exitId === winner.record.exitId) continue
              localStorage.removeItem(entry.key)
              inMemoryStampByExitId.delete(entry.record.exitId)
              cleanedExitIds.add(entry.record.exitId)
            }
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
          } else if (result.exitRetained) {
            // 胜者已安全保留在 `exit:` 键中；清理同组已淘汰的旧退出记录以释放配额，并缓存稳定序号供直接补发
            inMemoryStampByExitId.set(winner.record.exitId, stamp)
            for (const entry of liveEntries) {
              if (entry.key === winner.key && entry.record.exitId === winner.record.exitId) continue
              try {
                localStorage.removeItem(entry.key)
                inMemoryStampByExitId.delete(entry.record.exitId)
                cleanedExitIds.add(entry.record.exitId)
              } catch {
                // ignore
              }
            }
            clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
          }
        } catch {
          // keep exit record for next retry if storage still constrained
        }
      })
    })
  }
}

// ---------------------------------------------------------------------------
// Queue Read / Lookup / Registration / Unified Confirmation / Recovery
// ---------------------------------------------------------------------------

function buildExitBackedProgressItem(record: StoredExitProgress): OfflineProgressItem {
  const cachedStamp = inMemoryStampByExitId.get(record.exitId)
  return {
    ...record.item,
    eventId: record.exitId,
    originExitId: record.exitId,
    fromExitRecord: true,
    ...(cachedStamp ? { clientId: cachedStamp.clientId, clientSeq: cachedStamp.clientSeq } : {}),
  }
}

function collectExitCausalAncestryLocked(record: StoredExitProgress): {
  ancestorExitIds: Set<string>
  observedSlotEventIds: Set<string>
} {
  const ancestorExitIds = new Set<string>()
  const observedSlotEventIds = new Set<string>()
  const visited = new Set<string>([record.exitId])
  if (record.observedSlotEventId) observedSlotEventIds.add(record.observedSlotEventId)
  const seeds: string[] = []
  if (record.prevExitId) seeds.push(record.prevExitId)
  if (record.extraPrevExitIds) {
    for (const pid of record.extraPrevExitIds) {
      if (pid) seeds.push(pid)
    }
  }
  let seedIdx = 0
  while (seedIdx < seeds.length) {
    const curId = seeds[seedIdx++]
    if (!curId || visited.has(curId)) continue
    visited.add(curId)
    ancestorExitIds.add(curId)
    try {
      const rawPred = localStorage.getItem(progressExitEventKey(curId))
      if (!rawPred) continue
      const parsedPred = JSON.parse(rawPred) as StoredExitProgress
      if (parsedPred?.observedSlotEventId) observedSlotEventIds.add(parsedPred.observedSlotEventId)
      if (parsedPred?.prevExitId && !visited.has(parsedPred.prevExitId)) seeds.push(parsedPred.prevExitId)
      if (parsedPred?.extraPrevExitIds) {
        for (const pid of parsedPred.extraPrevExitIds) {
          if (pid && !visited.has(pid)) seeds.push(pid)
        }
      }
    } catch {
      // ignore corrupted ancestor
    }
  }
  return { ancestorExitIds, observedSlotEventIds }
}

/**
 * 在 `withBookNetworkLock` 内以 `withBookStorageLock` 原子重读、校验有效性并按需为退出记录分配序号：
 * - 若等待锁期间该退出记录已被删除、已被更新主槽位/更新退出记录替代、或已被已确认水位淘汰，直接清理并返回 `null`（绝不给已过期退出记录分配更高序号）；
 * - 严格遵守 Level 1 (`withBookNetworkLock`) → Level 2 (`withBookStorageLock`) → Level 3 (`withLegacyQueueLock`) 无环锁序。
 */
export function prepareOfflineProgressForSubmit(item: OfflineProgressItem): Promise<OfflineProgressItem | null> {
  return withBookStorageLock(item.sourceId, item.bookUrl, async () => {
    const normSha = item.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = item.expectedLocalParsedVersion?.trim() || ''
    const slotKey = progressSlotKey(item.sourceId, item.bookUrl, normSha, normParsed)
    if (!item.eventId) {
      if (isOfflineProgressSupersededByConfirmed(item) || isItemSupersededByInMemoryEntry(item)) return null
      return item
    }

    // 1. 纯内存未落盘兜底条目
    const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
    if (memEntry && memEntry.item.eventId === item.eventId) {
      if (isOfflineProgressSupersededByConfirmed(memEntry.item)) {
        inMemoryUnpersistedByBookVersion.delete(slotKey)
        return null
      }
      if (isInMemoryEntrySupersededByPersistedSlot(memEntry.item)) {
        return null
      }
      return memEntry.item
    }

    // 2. 持久化主槽位条目
    let existingSlot: OfflineProgressItem | null = null
    try {
      const slotRaw = localStorage.getItem(slotKey)
      if (slotRaw) {
        const parsed = JSON.parse(slotRaw) as OfflineProgressItem
        observePersistedClientWatermark(parsed)
        if (parsed) existingSlot = parsed
      }
    } catch {
      // ignore storage read errors
    }
    if (existingSlot && existingSlot.eventId === item.eventId) {
      if (isOfflineProgressSupersededByConfirmed(existingSlot)) {
        try {
          localStorage.removeItem(slotKey)
          markPendingRemovalCleaned(item.sourceId, item.bookUrl, item.eventId, normSha, normParsed)
          if (existingSlot.originExitId) {
            markPendingRemovalCleaned(item.sourceId, item.bookUrl, existingSlot.originExitId, normSha, normParsed)
          }
        } catch {
          // ignore
        }
        return null
      }
      if (isItemSupersededByInMemoryEntry(existingSlot)) {
        return null
      }
      return existingSlot
    }

    // 3. 当前格式退出兜底键（原子核实存在性、因果胜者与已确认水位后再分配稳定序号）
    const exitKey = progressExitEventKey(item.eventId)
    let parsedExit: StoredExitProgress | null = null
    try {
      const exitRaw = localStorage.getItem(exitKey)
      if (exitRaw) {
        const candidate = JSON.parse(exitRaw) as StoredExitProgress
        if (
          candidate?.exitId === item.eventId &&
          candidate.item &&
          !(candidate.originTabId === currentTabId && !candidate.registrationSettled) &&
          matchesExactBookVersion(candidate.item, item.sourceId, item.bookUrl, normSha, normParsed)
        ) {
          parsedExit = candidate
        }
      }
    } catch {
      // ignore storage read errors
    }
    if (parsedExit) {
      const discardExitLocked = () => {
        try {
          localStorage.removeItem(exitKey)
          inMemoryStampByExitId.delete(parsedExit!.exitId)
          clearExitHeadIfMatchingLocked(item.sourceId, item.bookUrl, normSha, normParsed, new Set([parsedExit!.exitId]))
          markPendingRemovalCleaned(item.sourceId, item.bookUrl, parsedExit!.exitId, normSha, normParsed)
        } catch {
          // ignore
        }
      }
      if (isExitRecordSupersededByConfirmed(parsedExit.item, parsedExit.exitId)) {
        discardExitLocked()
        return null
      }
      const { ancestorExitIds, observedSlotEventIds } = collectExitCausalAncestryLocked(parsedExit)
      if (isExitWinnerSupersededByConfirmed({ key: exitKey, record: parsedExit }, ancestorExitIds, observedSlotEventIds)) {
        discardExitLocked()
        return null
      }
      if (isExitShadowedByRemoteUnpersisted(slotKey, parsedExit, ancestorExitIds, observedSlotEventIds)) {
        return null
      }
      if (memEntry) {
        const memItem = memEntry.item
        const exitStrictlyAfterMem =
          (memItem.eventId != null && observedSlotEventIds.has(memItem.eventId)) ||
          (memItem.originExitId != null && ancestorExitIds.has(memItem.originExitId))
        if (
          memEntry.supersededIds.has(parsedExit.exitId) ||
          (!exitStrictlyAfterMem && (memItem.updatedAt || 0) >= (parsedExit.item.updatedAt || 0))
        ) {
          memEntry.supersededIds.add(parsedExit.exitId)
          return null
        }
      }
      if (existingSlot) {
        const exitStrictlyAfterSlot =
          (existingSlot.eventId != null && observedSlotEventIds.has(existingSlot.eventId)) ||
          (existingSlot.originExitId != null && ancestorExitIds.has(existingSlot.originExitId))
        if (!exitStrictlyAfterSlot && (existingSlot.updatedAt || 0) >= (parsedExit.item.updatedAt || 0)) {
          discardExitLocked()
          return null
        }
      }
      // 核实头指针是否已指向另一条更新的当前格式退出记录（沿完整前驱链判定多层传递因果关系）
      try {
        const headKey = progressExitHeadKey(item.sourceId, item.bookUrl, normSha, normParsed)
        const curHead = localStorage.getItem(headKey)
        if (curHead && curHead !== EXIT_HEAD_IDLE_SENTINEL && curHead !== parsedExit.exitId) {
          const headExitKey = progressExitEventKey(curHead)
          const headRaw = localStorage.getItem(headExitKey)
          if (headRaw) {
            const headRecord = JSON.parse(headRaw) as StoredExitProgress
            if (
              headRecord?.exitId === curHead &&
              headRecord.item &&
              matchesExactBookVersion(headRecord.item, item.sourceId, item.bookUrl, normSha, normParsed)
            ) {
              const headAncestry = collectExitCausalAncestryLocked(headRecord)
              if (headAncestry.ancestorExitIds.has(parsedExit.exitId)) {
                return null
              }
              if (!ancestorExitIds.has(headRecord.exitId)) {
                const { winner } = selectCausalExitWinner([
                  { key: exitKey, record: parsedExit },
                  { key: headExitKey, record: headRecord },
                ])
                if (winner.record.exitId !== parsedExit.exitId) {
                  return null
                }
              }
            }
          }
        }
      } catch {
        // ignore head check errors
      }
      const stamp = allocateExitRecordStampLocked(item.sourceId, item.bookUrl, parsedExit)
      return {
        ...parsedExit.item,
        eventId: parsedExit.exitId,
        originExitId: parsedExit.exitId,
        fromExitRecord: true,
        clientId: stamp.clientId,
        clientSeq: stamp.clientSeq,
      }
    }

    // 4. 生产基线 `main@b00c9d6` 遗留旧数组条目
    try {
      if (item.eventId.startsWith('legacy:') || localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
        const legacy = readUnmigratedLegacyQueue().find(
          (entry) => entry.eventId === item.eventId && entry.sourceId === item.sourceId && entry.bookUrl === item.bookUrl,
        )
        if (legacy) {
          if (isOfflineProgressSupersededByConfirmed(legacy)) {
            await removeLegacyQueueMatching(
              (entry) => entry.eventId === legacy.eventId && entry.sourceId === legacy.sourceId && entry.bookUrl === legacy.bookUrl,
            )
            return null
          }
          if (isItemSupersededByInMemoryEntry(legacy)) {
            return null
          }
          return legacy
        }
      }
    } catch {
      // ignore storage read errors
    }

    // 目标事件已不存在（等待锁期间已被更新保存清除）：回收缓存并终止提交
    inMemoryStampByExitId.delete(item.eventId)
    return null
  })
}

function readOfflineProgressQueue(filterBook?: { sourceId: string; bookUrl: string }): OfflineProgressItem[] {
  const itemsById = new Map<string, OfflineProgressItem>()
  const slotItemBySlotKey = new Map<string, OfflineProgressItem>()
  const exitGroupsBySlotKey = new Map<string, Array<{ key: string; record: StoredExitProgress }>>()
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith(OFFLINE_PROGRESS_SLOT_PREFIX)) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as OfflineProgressItem
          if (!parsed || typeof parsed.sourceId !== 'string' || typeof parsed.bookUrl !== 'string') continue
          observePersistedClientWatermark(parsed)
          if (filterBook && (parsed.sourceId !== filterBook.sourceId || parsed.bookUrl !== filterBook.bookUrl)) continue
          const id = typeof parsed.eventId === 'string' && parsed.eventId.length > 0 ? parsed.eventId : key
          const normalized = { ...parsed, eventId: id }
          itemsById.set(id, normalized)
          slotItemBySlotKey.set(key, normalized)
        } catch {
          // ignore corrupted slot
        }
      } else if (key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) {
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const parsed = JSON.parse(raw) as StoredExitProgress
          if (!parsed?.exitId || !parsed.item || typeof parsed.item.sourceId !== 'string' || typeof parsed.item.bookUrl !== 'string') {
            continue
          }
          if (filterBook && (parsed.item.sourceId !== filterBook.sourceId || parsed.item.bookUrl !== filterBook.bookUrl)) {
            continue
          }
          if (parsed.originTabId === currentTabId && !parsed.registrationSettled) continue
          if (isExitRecordSupersededInMemory(parsed.item, parsed.exitId)) continue
          const slotKey = progressSlotKey(
            parsed.item.sourceId,
            parsed.item.bookUrl,
            parsed.item.expectedLocalFileSha256,
            parsed.item.expectedLocalParsedVersion,
          )
          let bucket = exitGroupsBySlotKey.get(slotKey)
          if (!bucket) {
            bucket = []
            exitGroupsBySlotKey.set(slotKey, bucket)
          }
          bucket.push({ key, record: parsed })
        } catch {
          // ignore corrupted exit record
        }
      }
    }
  } catch {
    // ignore storage read errors (e.g., SecurityError)
  }
  // 配额持续不足时，允许已落盘且未能提升为主槽位的退出记录直接参与网络补发（保留原 `exit:` 键直至 200/409 确认）
  for (const [slotKey, entries] of exitGroupsBySlotKey.entries()) {
    const { winner, ancestorExitIds, observedSlotEventIds } = selectCausalExitWinner(entries)
    if (isExitWinnerSupersededByConfirmed(winner, ancestorExitIds, observedSlotEventIds)) continue
    if (isExitShadowedByRemoteUnpersisted(slotKey, winner.record, ancestorExitIds, observedSlotEventIds)) continue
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
        continue
      }
    }
    const existingSlot = slotItemBySlotKey.get(slotKey)
    if (existingSlot) {
      const exitStrictlyAfterSlot =
        (existingSlot.eventId != null && observedSlotEventIds.has(existingSlot.eventId)) ||
        (existingSlot.originExitId != null && ancestorExitIds.has(existingSlot.originExitId))
      if (!exitStrictlyAfterSlot && (existingSlot.updatedAt || 0) >= (winner.record.item.updatedAt || 0)) {
        continue
      }
      // 退出记录明确更新于未能被覆盖的旧主槽位时，本次补发直接提交退出记录并抑制旧主槽位，避免先发出旧进度
      if (existingSlot.eventId) {
        itemsById.delete(existingSlot.eventId)
      }
    }
    if (!itemsById.has(winner.record.exitId)) {
      itemsById.set(winner.record.exitId, buildExitBackedProgressItem(winner.record))
    }
  }
  for (const memEntry of inMemoryUnpersistedByBookVersion.values()) {
    const memItem = memEntry.item
    if (filterBook && (memItem.sourceId !== filterBook.sourceId || memItem.bookUrl !== filterBook.bookUrl)) continue
    if (memItem.eventId && !itemsById.has(memItem.eventId)) {
      itemsById.set(memItem.eventId, memItem)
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

/** O(1) 优先查内存兜底，再查 `(book, version)` 主槽位键与直接 `exit:<eventId>` 键，确保存储不可读或配额受限时均可正常补发。 */
export function getOfflineProgressById(
  eventId?: string,
  hint?: OfflineProgressLookupHint,
): OfflineProgressItem | null {
  if (!eventId) return null
  if (hint) {
    const normSha = hint.expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = hint.expectedLocalParsedVersion?.trim() || ''
    const slotKey = progressSlotKey(hint.sourceId, hint.bookUrl, normSha, normParsed)
    const memEntry = inMemoryUnpersistedByBookVersion.get(slotKey)
    if (memEntry?.item.eventId === eventId) return memEntry.item
    try {
      const slotRaw = localStorage.getItem(slotKey)
      if (slotRaw) {
        const parsed = JSON.parse(slotRaw) as OfflineProgressItem
        observePersistedClientWatermark(parsed)
        if (parsed?.eventId === eventId) return parsed
      }
      const exitRaw = localStorage.getItem(progressExitEventKey(eventId))
      if (exitRaw) {
        const parsedExit = JSON.parse(exitRaw) as StoredExitProgress
        if (
          parsedExit?.exitId === eventId &&
          parsedExit.item &&
          !(parsedExit.originTabId === currentTabId && !parsedExit.registrationSettled) &&
          matchesExactBookVersion(parsedExit.item, hint.sourceId, hint.bookUrl, normSha, normParsed)
        ) {
          return buildExitBackedProgressItem(parsedExit)
        }
      }
      if (eventId.startsWith('legacy:') || localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
        return readUnmigratedLegacyQueue().find(
          (item) => item.eventId === eventId && item.sourceId === hint.sourceId && item.bookUrl === hint.bookUrl,
        ) ?? null
      }
    } catch {
      // ignore storage read errors
    }
    return null
  }
  for (const memEntry of inMemoryUnpersistedByBookVersion.values()) {
    if (memEntry.item.eventId === eventId) return memEntry.item
  }
  try {
    const exitRaw = localStorage.getItem(progressExitEventKey(eventId))
    if (exitRaw) {
      const parsedExit = JSON.parse(exitRaw) as StoredExitProgress
      if (
        parsedExit?.exitId === eventId &&
        parsedExit.item &&
        !(parsedExit.originTabId === currentTabId && !parsedExit.registrationSettled)
      ) {
        return buildExitBackedProgressItem(parsedExit)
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

/**
 * 在已持有 `withBookStorageLock` 内部执行单键原子落盘（零全量 `localStorage.key()` 扫描）：
 * - 持久化 `originExitId` 支持同毫秒因果判定；
 * - 单键原子覆盖 `slotKey`，配额不足时尝试临时腾出自身退出键与头指针，仍失败则恢复退出键（`registrationSettled = true`）或降级至内存兜底；
 * - 本次操作返回的 `supersededEventIds` 无 64 条截断，确保确认清理删净全部已持久化前驱。
 */
export async function enqueueOfflineProgressLocked(
  progress: OfflineProgressItem,
  stamp?: ProgressClientStamp,
  options?: EnqueueOfflineOptions,
): Promise<{ eventId: string; persisted: boolean; exitRetained: boolean; supersededEventIds: string[] }> {
  const ownExitId = options?.ownExitId ?? null
  const ownExitStorageKey = ownExitId ? progressExitEventKey(ownExitId) : null
  const eventId = progress.eventId || generateProgressEventId()
  const originExitId = progress.originExitId ?? ownExitId ?? undefined
  const entry: OfflineProgressItem = { ...progress, eventId, originExitId }
  const normSha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = entry.expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const headKey = progressExitHeadKey(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const bookSlotKeys = deterministicBookSlotKeys(entry.sourceId, entry.bookUrl, normSha, normParsed)
  const saveStartAt = options?.saveStartAt ?? entry.updatedAt ?? Date.now()

  const newPersistedSupersededIds: string[] = []
  const chainExitIdsToClean: string[] = []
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
          if (parsed.extraPrevExitIds) {
            for (const oldPred of parsed.extraPrevExitIds) {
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
      ensureConfirmBroadcastChannel()
      for (const k of bookSlotKeys) {
        if (k === slotKey) continue
        const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
        if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          inMemoryUnpersistedByBookVersion.delete(k)
        }
      }
      const memSupersededSet = carriedMemSupersededSet ?? new Set<string>()
      const memUnobserved = storageReadFailed || effectiveStamp?.clientId === ephemeralClientId
      const memCutoff = makeCutoffFromStamp(effectiveStamp, memSupersededSet)
      if (memCutoff && memUnobserved && effectiveStamp?.clientId) {
        memCutoff.confirmedClientId = effectiveStamp.clientId
        memCutoff.unobservedCutoffAt = saveStartAt
      }
      let observedConfirmNonce = options?.observedConfirmNonce
      if (observedConfirmNonce === undefined && !storageReadFailed) {
        const sharedNow = readSharedConfirmedWatermark(entry.sourceId, entry.bookUrl, normSha, normParsed)
        observedConfirmNonce = sharedNow === undefined ? undefined : (sharedNow?.n ?? null)
      }
      inMemoryUnpersistedByBookVersion.set(slotKey, {
        item: entry,
        stamp: effectiveStamp,
        cutoff: memCutoff,
        supersededIds: memSupersededSet,
        saveStartAt,
        unobservedDiskWatermarkPossible: memUnobserved,
        observedConfirmNonce,
      })
      broadcastUnpersistedNotice(slotKey, eventId, saveStartAt, memSupersededSet, effectiveStamp)
    } else {
      if (ownExitId && effectiveStamp) {
        inMemoryStampByExitId.set(ownExitId, effectiveStamp)
      }
      for (const k of bookSlotKeys) {
        const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
        if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
          inMemoryUnpersistedByBookVersion.delete(k)
          broadcastUnpersistedCleared(k, memItem.eventId)
        }
      }
    }
    return { eventId, persisted: false, exitRetained, supersededEventIds }
  }

  // 主槽位落盘成功：清理内存兜底、自身及前驱退出链、旧版本遗留本地书槽位与旧数组匹配项
  for (const k of bookSlotKeys) {
    const memItem = inMemoryUnpersistedByBookVersion.get(k)?.item
    if (memItem && shouldSupersedeExistingItem(memItem, entry.sourceId, entry.bookUrl, normSha, normParsed, cutoff)) {
      inMemoryUnpersistedByBookVersion.delete(k)
      broadcastUnpersistedCleared(k, memItem.eventId)
    }
  }
  try {
    const cleanedExitIds = new Set<string>()
    if (ownExitId && ownExitStorageKey) {
      localStorage.removeItem(ownExitStorageKey)
      cleanedExitIds.add(ownExitId)
    }
    for (const prevExitId of chainExitIdsToClean) {
      localStorage.removeItem(progressExitEventKey(prevExitId))
      cleanedExitIds.add(prevExitId)
    }
    clearExitHeadIfMatchingLocked(entry.sourceId, entry.bookUrl, normSha, normParsed, cleanedExitIds)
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

/**
 * 统一确认清理逻辑（在线 PUT 200/409 与离线补发 200/409 共用），在 `withBookStorageLock` 内原子执行：
 * - 按 `(book, version)` 独立维护已确认水位，某版本 409 绝不抹掉另一版本的确认状态；
 * - 清理前即纳入 `unobservedCutoffAt`，确保请求途中存储恢复时立即清掉未观测旧槽位与旧数组；
 * - 清理任一存储位置失败时，仅把实际落盘的未清理前驱保留在无截断 `pendingRemovalIds` 中。
 */
async function confirmProgressLocked(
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
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
  const confirmedStartAt = opts.saveStartAt ?? Date.now()
  const predecessorIds = new Set<string>(supersededEventIds ?? [])
  const matchIds = new Set<string>(predecessorIds)
  if (ownEventId) matchIds.add(ownEventId)
  if (ownExitId) matchIds.add(ownExitId)

  const preCleanUnobserved = opts.unobservedDiskWatermarkPossible || stamp.clientId === ephemeralClientId
  const cutoff = makeCutoffFromStamp(stamp, matchIds)!
  if (preCleanUnobserved && stamp.clientId) {
    cutoff.confirmedClientId = stamp.clientId
    cutoff.unobservedCutoffAt = confirmedStartAt
  }

  let exitReadFailed = false
  let slotReadFailed = false
  let slotRemoveFailed = false
  let legacyArrayFailed = false
  let legacyReadFailed = false
  const failedDirectExitIds = new Set<string>()
  const failedSlotIds = new Set<string>()
  const failedLegacyIds = new Set<string>()
  const cleanedExitIds = new Set<string>()
  const ownEventPersisted = opts.ownPersisted ?? false
  const ownExitStillOnDisk = opts.ownExitPersisted ?? false
  // 只要 writeSyncExitProgress 成功返回非空 ownExitId，即具有明确的磁盘落盘证据；
  // 若后续异步登记阶段未将主槽位落盘（例如登记时存储临时不可读），自身退出键仍留在盘上，确认时必须清理。
  const ownExitPossiblyOnDisk = Boolean(ownExitId && (ownExitStillOnDisk || !ownEventPersisted))

  const bookSlotKeys = deterministicBookSlotKeys(sourceId, bookUrl, normSha, normParsed)
  for (const k of bookSlotKeys) {
    const staleMem = inMemoryUnpersistedByBookVersion.get(k)
    if (!staleMem) continue
    if (shouldSupersedeExistingItem(staleMem.item, sourceId, bookUrl, normSha, normParsed, cutoff)) {
      for (const sid of staleMem.supersededIds) {
        if (sid) {
          predecessorIds.add(sid)
          matchIds.add(sid)
        }
      }
      inMemoryUnpersistedByBookVersion.delete(k)
      broadcastUnpersistedCleared(k, staleMem.item.eventId)
    }
  }

  try {
    // 仅对实际可能存在于磁盘的退出键执行删除（排除从未落盘的纯内存 ownEventId 与 legacy: 条目；保留所有非空 ownExitId）
    const exitIdsToClean = new Set<string>()
    for (const id of predecessorIds) {
      if (id && !id.startsWith('legacy:')) exitIdsToClean.add(id)
    }
    if (ownExitId) {
      exitIdsToClean.add(ownExitId)
    }
    for (const exitIdToClean of exitIdsToClean) {
      try {
        localStorage.removeItem(progressExitEventKey(exitIdToClean))
        inMemoryStampByExitId.delete(exitIdToClean)
        cleanedExitIds.add(exitIdToClean)
      } catch {
        failedDirectExitIds.add(exitIdToClean)
      }
    }
    if (ownEventId) inMemoryStampByExitId.delete(ownEventId)
    if (ownExitId) inMemoryStampByExitId.delete(ownExitId)
    // 仅在保存发起时存在未观测磁盘状态的异常确认路径中，补查同书同版本当前格式退出记录，
    // 复用因果链与时间戳规则清除严格早于本次确认的旧记录，同时保护确认之后的新退出记录。
    if (preCleanUnobserved) {
      const unobservedExitEntries: Array<{ key: string; record: StoredExitProgress }> = []
      try {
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
              shouldSupersedeExistingItem(parsed.item, sourceId, bookUrl, normSha, normParsed)
            ) {
              unobservedExitEntries.push({ key, record: parsed })
            }
          } catch {
            // ignore corrupted exit record
          }
        }
      } catch {
        exitReadFailed = true
      }
      if (unobservedExitEntries.length > 0) {
        const byExitId = new Map<string, StoredExitProgress>()
        for (const entry of unobservedExitEntries) {
          byExitId.set(entry.record.exitId, entry.record)
        }
        const strictlyAfterCache = new Map<string, boolean>()
        const isExitStrictlyAfterConfirmed = (exitId: string, stack = new Set<string>()): boolean => {
          const cached = strictlyAfterCache.get(exitId)
          if (cached !== undefined) return cached
          if (stack.has(exitId)) return false
          stack.add(exitId)
          const rec = byExitId.get(exitId)
          if (!rec) return false
          let after =
            (ownEventId != null && rec.observedSlotEventId === ownEventId) ||
            (ownExitId != null && (rec.prevExitId === ownExitId || Boolean(rec.extraPrevExitIds?.includes(ownExitId))))
          if (!after && rec.prevExitId && byExitId.has(rec.prevExitId)) {
            after = isExitStrictlyAfterConfirmed(rec.prevExitId, stack)
          }
          if (!after && rec.extraPrevExitIds) {
            for (const pid of rec.extraPrevExitIds) {
              if (pid && byExitId.has(pid) && isExitStrictlyAfterConfirmed(pid, stack)) {
                after = true
                break
              }
            }
          }
          stack.delete(exitId)
          strictlyAfterCache.set(exitId, after)
          return after
        }
        const extraCleanedHeadVersions = new Map<string, { sha: string; parsed: string }>()
        for (const entry of unobservedExitEntries) {
          const rec = entry.record
          if (rec.originTabId === currentTabId && !rec.registrationSettled) continue
          if (ownExitId && rec.exitId === ownExitId) continue
          if ((rec.createdAt || 0) >= confirmedStartAt) continue
          if (isExitStrictlyAfterConfirmed(rec.exitId)) continue
          try {
            localStorage.removeItem(entry.key)
            inMemoryStampByExitId.delete(rec.exitId)
            cleanedExitIds.add(rec.exitId)
            predecessorIds.add(rec.exitId)
            matchIds.add(rec.exitId)
            const recSha = rec.item.expectedLocalFileSha256?.trim().toLowerCase() || ''
            const recParsed = rec.item.expectedLocalParsedVersion?.trim() || ''
            if (recSha !== normSha || recParsed !== normParsed) {
              extraCleanedHeadVersions.set(`${recSha}\u0000${recParsed}`, { sha: recSha, parsed: recParsed })
            }
          } catch {
            failedDirectExitIds.add(rec.exitId)
            predecessorIds.add(rec.exitId)
            matchIds.add(rec.exitId)
          }
        }
        for (const v of extraCleanedHeadVersions.values()) {
          clearExitHeadIfMatchingLocked(sourceId, bookUrl, v.sha, v.parsed, cleanedExitIds)
        }
      }
    }
    clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, cleanedExitIds)
    for (const k of bookSlotKeys) {
      let raw: string | null = null
      try {
        raw = localStorage.getItem(k)
      } catch {
        slotReadFailed = true
        continue
      }
      if (!raw) continue
      try {
        const item = JSON.parse(raw) as OfflineProgressItem
        if (item && shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff)) {
          try {
            localStorage.removeItem(k)
          } catch {
            slotRemoveFailed = true
            if (item.eventId) failedSlotIds.add(item.eventId)
            if (item.originExitId) failedSlotIds.add(item.originExitId)
          }
        }
      } catch {
        // ignore
      }
    }
    const legacyResult = await removeLegacyQueueMatching(
      (item) => shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed, cutoff),
      failedLegacyIds,
    )
    if (!legacyResult.ok) legacyArrayFailed = true
    if (legacyResult.readFailed) legacyReadFailed = true
  } catch {
    slotReadFailed = true
  }

  const exitKeyFailed = exitReadFailed || failedDirectExitIds.size > 0
  const slotFailed = slotReadFailed || slotRemoveFailed || failedSlotIds.size > 0
  const anyStorageCleanFailed = exitKeyFailed || slotFailed || legacyArrayFailed
  const unresolvedPendingIds = new Set<string>()
  if (anyStorageCleanFailed) {
    for (const id of failedDirectExitIds) {
      if (predecessorIds.has(id) || (ownExitId === id && ownExitPossiblyOnDisk)) {
        unresolvedPendingIds.add(id)
      }
    }
    for (const id of failedSlotIds) {
      if (predecessorIds.has(id) || (ownEventId === id && ownEventPersisted) || (ownExitId === id && ownExitPossiblyOnDisk)) {
        unresolvedPendingIds.add(id)
      }
    }
    for (const id of failedLegacyIds) unresolvedPendingIds.add(id)
    const unknownScanOrSlotFailure = exitReadFailed || slotReadFailed
    for (const id of predecessorIds) {
      if (unknownScanOrSlotFailure || (legacyReadFailed && id.startsWith('legacy:'))) {
        unresolvedPendingIds.add(id)
      }
    }
    if (ownExitId && ownExitPossiblyOnDisk && (unknownScanOrSlotFailure || failedDirectExitIds.has(ownExitId))) {
      unresolvedPendingIds.add(ownExitId)
    }
    if (ownEventId && ownEventPersisted && (unknownScanOrSlotFailure || failedSlotIds.has(ownEventId))) {
      unresolvedPendingIds.add(ownEventId)
    }
  }

  // 在清理完槽位与退出键后传播并尽力持久化跨标签页共享确认水位（含因果事件 ID）
  writeSharedConfirmedWatermarkLocked(
    sourceId,
    bookUrl,
    normSha,
    normParsed,
    confirmedStartAt,
    stamp.clientId || null,
    stamp.clientSeq > 0 ? stamp.clientSeq : null,
    ownEventId ?? null,
    ownExitId ?? null,
  )

  const unobservedDisk = preCleanUnobserved || anyStorageCleanFailed
  const prev = lastConfirmedProgressByBookVersion.get(slotKey)
  if (!prev) {
    const trackedIds = new Set<string>()
    for (const id of predecessorIds) {
      if (!unresolvedPendingIds.has(id)) addBoundedSupersededId(trackedIds, id)
    }
    setConfirmedWatermark(sourceId, bookUrl, normSha, normParsed, {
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
      unobservedDiskWatermarkPossible: unobservedDisk,
    })
  } else {
    prev.pruneLegacy = true
    if (confirmedStartAt >= prev.confirmedStartAt) {
      prev.confirmedStartAt = confirmedStartAt
      prev.confirmedExitId = ownExitId ?? null
      prev.confirmedEventId = ownEventId ?? null
      prev.confirmedClientId = stamp.clientId || null
      prev.unobservedDiskWatermarkPossible = unobservedDisk
    }
    for (const [cid, seq] of cutoff.maxSeqByClientId.entries()) {
      const existing = prev.maxSeqByClientId.get(cid) ?? 0
      if (seq > existing) prev.maxSeqByClientId.set(cid, seq)
    }
    for (const id of matchIds) {
      if (!unresolvedPendingIds.has(id)) prev.pendingRemovalIds.delete(id)
    }
    // 存储恢复正常且本次清理全部成功时，顺带尝试清理并回收历史残留的 pendingRemovalIds
    if (!anyStorageCleanFailed && prev.pendingRemovalIds.size > 0) {
      let legacyQueuePresent = false
      try {
        legacyQueuePresent = localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null
      } catch {
        legacyQueuePresent = true
      }
      for (const staleId of Array.from(prev.pendingRemovalIds)) {
        if (staleId.startsWith('legacy:')) {
          if (!legacyQueuePresent) {
            prev.pendingRemovalIds.delete(staleId)
            addBoundedSupersededId(prev.supersededEventIds, staleId)
          }
        } else {
          try {
            localStorage.removeItem(progressExitEventKey(staleId))
            prev.pendingRemovalIds.delete(staleId)
            addBoundedSupersededId(prev.supersededEventIds, staleId)
          } catch {
            // keep pending until actually removed
          }
        }
      }
    }
    for (const id of unresolvedPendingIds) prev.pendingRemovalIds.add(id)
    for (const id of predecessorIds) {
      if (!prev.pendingRemovalIds.has(id)) addBoundedSupersededId(prev.supersededEventIds, id)
    }
  }
}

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
    confirmProgressLocked(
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

/** 离线补发确认（200 或 409）后原子清理：内存与持久化事件共用 `confirmProgressLocked` 统一确认逻辑。 */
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
      broadcastUnpersistedCleared(slotKey, memEntry.item.eventId)
      await confirmProgressLocked(
        item.sourceId,
        item.bookUrl,
        memStamp,
        item.expectedLocalFileSha256,
        item.expectedLocalParsedVersion,
        memSuperseded,
        item.eventId,
        item.originExitId ?? null,
        {
          saveStartAt: memEntry.saveStartAt,
          ownPersisted: false,
          ownExitPersisted: false,
          unobservedDiskWatermarkPossible: memEntry.unobservedDiskWatermarkPossible,
        },
      )
      return
    }
    // 若本次补发的是配额受限直接保留在 `exit:` 键中的记录，则连同其前驱退出链一并经由 `confirmProgressLocked` 原子清理
    if (item.eventId) {
      let directExitRecord: StoredExitProgress | null = null
      try {
        const exitRaw = localStorage.getItem(progressExitEventKey(item.eventId))
        if (exitRaw) {
          const parsedExit = JSON.parse(exitRaw) as StoredExitProgress
          if (parsedExit?.exitId === item.eventId) directExitRecord = parsedExit
        }
      } catch {
        // ignore
      }
      if (directExitRecord) {
        const ancestorIds = new Set<string>()
        const visited = new Set<string>([directExitRecord.exitId])
        if (directExitRecord.observedSlotEventId) ancestorIds.add(directExitRecord.observedSlotEventId)
        const seeds: string[] = []
        if (directExitRecord.prevExitId) seeds.push(directExitRecord.prevExitId)
        if (directExitRecord.extraPrevExitIds) {
          for (const pid of directExitRecord.extraPrevExitIds) {
            if (pid) seeds.push(pid)
          }
        }
        let seedIdx = 0
        while (seedIdx < seeds.length) {
          const curId = seeds[seedIdx++]
          if (!curId || visited.has(curId)) continue
          visited.add(curId)
          ancestorIds.add(curId)
          try {
            const rawPred = localStorage.getItem(progressExitEventKey(curId))
            if (!rawPred) continue
            const parsedPred = JSON.parse(rawPred) as StoredExitProgress
            if (parsedPred?.observedSlotEventId) ancestorIds.add(parsedPred.observedSlotEventId)
            if (parsedPred?.prevExitId && !visited.has(parsedPred.prevExitId)) seeds.push(parsedPred.prevExitId)
            if (parsedPred?.extraPrevExitIds) {
              for (const pid of parsedPred.extraPrevExitIds) {
                if (pid && !visited.has(pid)) seeds.push(pid)
              }
            }
          } catch {
            // ignore
          }
        }
        const cachedStamp = inMemoryStampByExitId.get(item.eventId)
        const exitStamp: ProgressClientStamp =
          cachedStamp ??
          (item.clientId && item.clientSeq ? { clientId: item.clientId, clientSeq: item.clientSeq } : { clientId: '', clientSeq: 0 })
        inMemoryStampByExitId.delete(item.eventId)
        await confirmProgressLocked(
          item.sourceId,
          item.bookUrl,
          exitStamp,
          item.expectedLocalFileSha256,
          item.expectedLocalParsedVersion,
          ancestorIds,
          item.eventId,
          item.eventId,
          {
            saveStartAt: directExitRecord.createdAt || item.updatedAt,
            ownPersisted: false,
            ownExitPersisted: true,
            unobservedDiskWatermarkPossible: exitStamp.clientId === ephemeralClientId,
          },
        )
        return
      }
    }
    // 持久化事件确认后，淘汰同版本严格更早或同客户端低序号的内存未落盘进度，并继承其前驱集合一起清理
    const bookSlotKeys = deterministicBookSlotKeys(item.sourceId, item.bookUrl, normSha, normParsed)
    const evictedWatermarks: Array<{ clientId: string; clientSeq: number }> = []
    const inheritedSupersededIds = new Set<string>()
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
          evictedWatermarks.push({ clientId: memItem.clientId, clientSeq: memItem.clientSeq })
        }
        for (const sid of staleMem.supersededIds) {
          if (sid && sid !== item.eventId) inheritedSupersededIds.add(sid)
        }
        inMemoryUnpersistedByBookVersion.delete(k)
        broadcastUnpersistedCleared(k, staleMem.item.eventId)
      }
    }
    const mergedStamp: ProgressClientStamp = {
      clientId: item.clientId || '',
      clientSeq: item.clientSeq || 0,
      extraWatermarks: evictedWatermarks.length > 0 ? evictedWatermarks : undefined,
    }
    if (inheritedSupersededIds.size > 0) {
      await confirmProgressLocked(
        item.sourceId,
        item.bookUrl,
        mergedStamp,
        item.expectedLocalFileSha256,
        item.expectedLocalParsedVersion,
        inheritedSupersededIds,
        item.eventId,
        item.originExitId ?? null,
        {
          saveStartAt: item.updatedAt,
          ownPersisted: true,
          ownExitPersisted: false,
        },
      )
      return
    }
    if (item.eventId) {
      let slotCleanedOk = true
      try {
        const slotRaw = localStorage.getItem(slotKey)
        if (slotRaw) {
          let parsed: OfflineProgressItem | null = null
          try {
            parsed = JSON.parse(slotRaw) as OfflineProgressItem
          } catch {
            // corrupted JSON -> ignore
          }
          if (parsed?.eventId === item.eventId) {
            try {
              localStorage.removeItem(slotKey)
              if (parsed.originExitId) markPendingRemovalCleaned(item.sourceId, item.bookUrl, parsed.originExitId, normSha, normParsed)
            } catch {
              slotCleanedOk = false
            }
          }
        }
      } catch {
        slotCleanedOk = false
      }
      if (slotCleanedOk && !item.eventId.startsWith('legacy:')) {
        markPendingRemovalCleaned(item.sourceId, item.bookUrl, item.eventId, normSha, normParsed)
        if (item.originExitId) markPendingRemovalCleaned(item.sourceId, item.bookUrl, item.originExitId, normSha, normParsed)
      }
      await removeLegacyQueueMatching((legacy) =>
        legacy.eventId === item.eventId && legacy.sourceId === item.sourceId && legacy.bookUrl === item.bookUrl,
      )
    }
    writeSharedConfirmedWatermarkLocked(
      item.sourceId,
      item.bookUrl,
      normSha,
      normParsed,
      item.updatedAt || Date.now(),
      item.clientId || null,
      item.clientSeq && item.clientSeq > 0 ? item.clientSeq : null,
      item.eventId ?? null,
      item.originExitId ?? null,
    )
    if ((item.clientId && item.clientSeq && item.clientSeq > 0) || evictedWatermarks.length > 0) {
      const prev = lastConfirmedProgressByBookVersion.get(slotKey)
      if (!prev) {
        const wmMap = new Map<string, number>()
        if (item.clientId && item.clientSeq && item.clientSeq > 0) wmMap.set(item.clientId, item.clientSeq)
        for (const wm of evictedWatermarks) {
          const cur = wmMap.get(wm.clientId) ?? 0
          if (wm.clientSeq > cur) wmMap.set(wm.clientId, wm.clientSeq)
        }
        setConfirmedWatermark(item.sourceId, item.bookUrl, normSha, normParsed, {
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
          unobservedDiskWatermarkPossible: false,
        })
      } else {
        if (item.clientId && item.clientSeq && item.clientSeq > 0) {
          const existing = prev.maxSeqByClientId.get(item.clientId) ?? 0
          if (item.clientSeq > existing) prev.maxSeqByClientId.set(item.clientId, item.clientSeq)
        }
        for (const wm of evictedWatermarks) {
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
    const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
    const normParsed = expectedLocalParsedVersion?.trim() || ''
    if (eventId) {
      const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)
      const memItem = inMemoryUnpersistedByBookVersion.get(slotKey)?.item
      if (memItem?.eventId === eventId) {
        inMemoryUnpersistedByBookVersion.delete(slotKey)
        broadcastUnpersistedCleared(slotKey, memItem.eventId)
      }
      inMemoryStampByExitId.delete(eventId)
      let slotOk = true
      let exitOk = true
      try {
        const slotRaw = localStorage.getItem(slotKey)
        if (slotRaw) {
          let parsed: OfflineProgressItem | null = null
          try {
            parsed = JSON.parse(slotRaw) as OfflineProgressItem
          } catch {
            // corrupted JSON -> ignore
          }
          if (parsed?.eventId === eventId) {
            try {
              localStorage.removeItem(slotKey)
              if (parsed.originExitId) markPendingRemovalCleaned(sourceId, bookUrl, parsed.originExitId, normSha, normParsed)
            } catch {
              slotOk = false
            }
          }
        }
      } catch {
        slotOk = false
      }
      if (!eventId.startsWith('legacy:')) {
        try {
          localStorage.removeItem(progressExitEventKey(eventId))
          clearExitHeadIfMatchingLocked(sourceId, bookUrl, normSha, normParsed, new Set([eventId]))
        } catch {
          exitOk = false
        }
        if (slotOk && exitOk) {
          markPendingRemovalCleaned(sourceId, bookUrl, eventId, normSha, normParsed)
        }
      }
      // `legacy:` 条目仅在 removeLegacyQueueMatching 实际删除/回写成功后才调用 markPendingRemovalCleaned
      await removeLegacyQueueMatching((item) =>
        item.eventId === eventId && item.sourceId === sourceId && item.bookUrl === bookUrl,
      )
      return
    }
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
      await removeLegacyQueueMatching((item) => shouldSupersedeExistingItem(item, sourceId, bookUrl, normSha, normParsed))
    } catch {
      // ignore
    }
  })
}

/**
 * 查询某本书当前仍未成功同步的同版本本地待发进度（开书补发失败时的兜底恢复源），
 * 与批量提升共用 `selectCausalExitWinner` 与 `isExitWinnerSupersededByConfirmed`。
 */
export function getPendingLocalProgressForBook(
  sourceId: string,
  bookUrl: string,
  expectedLocalFileSha256?: string,
  expectedLocalParsedVersion?: string,
): OfflineProgressItem | null {
  ensureConfirmBroadcastChannel()
  const normSha = expectedLocalFileSha256?.trim().toLowerCase() || ''
  const normParsed = expectedLocalParsedVersion?.trim() || ''
  const slotKey = progressSlotKey(sourceId, bookUrl, normSha, normParsed)

  let memCandidate: OfflineProgressItem | null = null
  const memItem = inMemoryUnpersistedByBookVersion.get(slotKey)?.item
  if (memItem && matchesExactBookVersion(memItem, sourceId, bookUrl, normSha, normParsed) && !isOfflineProgressSupersededByConfirmed(memItem)) {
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
      if (parsed && matchesExactBookVersion(parsed, sourceId, bookUrl, normSha, normParsed) && !isOfflineProgressSupersededInMemory(parsed)) {
        slotCandidate = parsed
      }
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(OFFLINE_PROGRESS_EXIT_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as StoredExitProgress
        if (parsed?.item && matchesExactBookVersion(parsed.item, sourceId, bookUrl, normSha, normParsed) && !isExitRecordSupersededInMemory(parsed.item, parsed.exitId)) {
          exitEntries.push({ key, record: parsed })
        }
      } catch {
        // ignore
      }
    }
    if (localStorage.getItem(OFFLINE_PROGRESS_QUEUE_KEY) !== null) {
      for (const legacy of readUnmigratedLegacyQueue()) {
        observePersistedClientWatermark(legacy)
        if (matchesExactBookVersion(legacy, sourceId, bookUrl, normSha, normParsed) && !isOfflineProgressSupersededInMemory(legacy)) {
          legacyCandidates.push(legacy)
        }
      }
    }
  } catch {
    // ignore
  }

  const candidates: OfflineProgressItem[] = []
  if (exitEntries.length > 0) {
    const { winner, ancestorExitIds, observedSlotEventIds } = selectCausalExitWinner(exitEntries)
    if (!isExitWinnerSupersededByConfirmed(winner, ancestorExitIds, observedSlotEventIds)) {
      const exitStrictlyAfter = (existing: OfflineProgressItem | null): boolean =>
        existing !== null && (
          (existing.eventId != null && observedSlotEventIds.has(existing.eventId)) ||
          (existing.originExitId != null && ancestorExitIds.has(existing.originExitId))
        )
      if (slotCandidate && exitStrictlyAfter(slotCandidate)) slotCandidate = null
      if (memCandidate && exitStrictlyAfter(memCandidate)) memCandidate = null
      candidates.push(winner.record.item)
    }
  }
  if (memCandidate) candidates.push(memCandidate)
  if (slotCandidate) candidates.push(slotCandidate)
  for (const legacy of legacyCandidates) candidates.push(legacy)

  if (candidates.length === 0) return null
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    const cand = candidates[i]
    const candClient = cand.clientId?.trim() || ''
    const bestClient = best.clientId?.trim() || ''
    if (candClient && candClient === bestClient && cand.clientSeq != null && best.clientSeq != null && cand.clientSeq !== best.clientSeq) {
      if (cand.clientSeq > best.clientSeq) best = cand
      continue
    }
    const candUpd = cand.updatedAt || 0
    const bestUpd = best.updatedAt || 0
    if (candUpd !== bestUpd) {
      if (candUpd > bestUpd) best = cand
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
    await flushPendingSharedWatermarks()
    if (filterBook) {
      await waitForBookRegistrations(filterBook.sourceId, filterBook.bookUrl)
      await waitForBookSaves(filterBook.sourceId, filterBook.bookUrl)
    }
    await migrateLegacyQueueIfPresent(filterBook)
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
      // 仅被尚未确认的内存进度覆盖，或旧内存进度已被更新的持久化槽位覆盖时跳过提交
      if (isItemSupersededByInMemoryEntry(item) || isInMemoryEntrySupersededByPersistedSlot(item)) {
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
        // 409 (如 local_file_version_mismatch) 代表服务端已替换或重解析版本，仅隔离清理该冲突版本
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
