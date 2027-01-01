import { M3eToolbar } from '@m3e/react/toolbar'
import { M3eBadge } from '@m3e/react/badge'
import { M3eCallout } from '@m3e/react/callout'
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eIcon } from '@m3e/react/icon'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eSplitButton } from '@m3e/react/split-button'
import { useTranslation } from 'react-i18next'
import {
  api,
  BookGroup,
  BookshelfItem,
  BookshelfRefreshStatus,
  BookshelfRefreshTarget,
  Chapter,
  SearchResult,
  SourceSummary,
} from '../../api'
import { confirmDialog } from '../../ConfirmDialog'
import { AutomationCenter } from '../../AutomationCenter'
import { BookCover } from '../../BookCover'
import { BookExportModal } from '../../BookExportModal'
import type { DeviceTaskTab } from '../../appRoutes'
import '../../icons'
import { parseBookVariables } from '../../lib/bookVariables'
import { isLocalBook } from '../../localBook'
import { LocalBookUploadModal } from './LocalBookUploadModal'
import { clearOfflineBook, getShelfSnapshot, saveShelfSnapshot } from '../../offlineCache'
import { cleanAuthor, cleanTitle } from '../../searchFilters'
import { ClearCacheScope, stepsForScope } from '../../shelfClearCache'
import { ShelfKindTag } from '../../ShelfKindTag'
import { SHELF_MODAL_SHELF, shelfItemKey, shelfModalReducer } from '../../shelfModalStack'
import { SourceSwitchModal } from '../../sourceSwitch'
import { toast } from '../../Toast'

import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import { M3eChip, M3eChipSet, M3eFilterChipSet } from '@m3e/react/chips'
import { GroupMenuButton, LgwEmptyState, LgwKpiCard, StatusPill, toDomId } from '../../ui/EntityPrimitives'
import {
  BatchMoveGroupModal,
  BookManageModal,
  ClearCacheScopeModal,
  GroupManageModal,
  ShelfBookDetailModal,
} from './ShelfModals'

const CACHE_POLL_GRACE_MS = 30_000
const SHELF_REFRESH_POLL_MS = 900
const SHELF_REFRESH_ONLY_FINISHED_KEY = 'legado-shelf-refresh-only-finished-v1'
const SHELF_VIEW_MODE_KEY = 'legado-shelf-view-mode-v1'

type ShelfSortMode = 'lastRead' | 'latestUpdate' | 'name' | 'progress'
type ShelfViewMode = 'grid' | 'list'

function needsShelfAttention(item: BookshelfItem) {
  return item.cacheState === 'failed' || item.cacheState === 'paused' || item.updateError
}

function hasCacheTask(item: BookshelfItem) {
  return item.cacheState === 'pending' || item.cacheState === 'caching'
}

function canRefreshBook(item: BookshelfItem) {
  return item.canUpdate !== false && !isLocalBook(item)
}

function readOnlyFinishedPreference(group: string): boolean {
  try {
    const raw = localStorage.getItem(SHELF_REFRESH_ONLY_FINISHED_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return (parsed as Record<string, unknown>)[group] === true
  } catch {
    return false
  }
}

function saveOnlyFinishedPreference(group: string, value: boolean) {
  try {
    const raw = localStorage.getItem(SHELF_REFRESH_ONLY_FINISHED_KEY)
    const parsed = raw ? JSON.parse(raw) as unknown : null
    const values = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
    values[group] = value
    localStorage.setItem(SHELF_REFRESH_ONLY_FINISHED_KEY, JSON.stringify(values))
  } catch {
    // ignore
  }
}

function readViewMode(): ShelfViewMode {
  try {
    return localStorage.getItem(SHELF_VIEW_MODE_KEY) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

function formatRelativeTime(timestampMs?: number): string {
  if (!timestampMs || timestampMs <= 0) return ''
  const diff = Date.now() - timestampMs
  if (diff < 60_000) return '刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(timestampMs).toLocaleDateString()
}

function isShelfInteractiveTarget(event: Event) {
  const path = event.composedPath ? event.composedPath() : [event.target]
  for (const n of path) {
    if (n === event.currentTarget) break
    if (n instanceof HTMLElement) {
      if (n.closest('m3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-menu') || n.tagName === 'BUTTON') return true
    }
  }
  return false
}

export default function ShelfPage({ onOpenBook, onOpenTasks, onShelfItemsChange, onRefreshRunningChange, sources }: {
  onOpenBook: (item: BookshelfItem) => void
  onOpenTasks: (section?: DeviceTaskTab) => void
  onShelfItemsChange: (items: BookshelfItem[]) => void
  onRefreshRunningChange: (running: boolean) => void
  sources: SourceSummary[]
}) {
  const { t } = useTranslation()
  const updateMenuId = useId()
  const sortMenuId = useId()
  const [items, setItems] = useState<BookshelfItem[]>([])
  const [shelfLoaded, setShelfLoaded] = useState(false)
  const [groups, setGroups] = useState<BookGroup[]>([])
  const [selectedGroup, setSelectedGroup] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'unread' | 'reading' | 'finished' | 'attention'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [sortMode, setSortMode] = useState<ShelfSortMode>('lastRead')
  const [viewMode, setViewMode] = useState<ShelfViewMode>(readViewMode)
  const [message, setMessage] = useState('')
  const [switchingItem, setSwitchingItem] = useState<BookshelfItem | null>(null)
  const [exportingItem, setExportingItem] = useState<BookshelfItem | null>(null)
  const [detailItem, setDetailItem] = useState<BookshelfItem | null>(null)
  const [shelfModal, dispatchShelfModal] = useReducer(shelfModalReducer, SHELF_MODAL_SHELF)
  const managingItem = shelfModal.layer === 'manage' ? shelfModal.item : null
  const clearingCacheItem = shelfModal.layer === 'clearCacheScope' ? shelfModal.item : null
  const [clearingCache, setClearingCache] = useState(false)
  const [clearingScope, setClearingScope] = useState<ClearCacheScope | null>(null)
  const [uploadModalOpen, setUploadModalOpen] = useState(false)
  const [pendingDropFiles, setPendingDropFiles] = useState<File[] | undefined>(undefined)
  const [dragOver, setDragOver] = useState(false)
  const [managingGroups, setManagingGroups] = useState(false)
  const [batchMode, setBatchMode] = useState(false)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())
  const [batchMoving, setBatchMoving] = useState(false)
  const previousStateRef = useRef<Map<string, string>>(new Map())
  const [refreshStatus, setRefreshStatus] = useState<BookshelfRefreshStatus | null>(null)
  const refreshWasRunningRef = useRef(false)
  const [refreshStarting, setRefreshStarting] = useState(false)
  const [onlyFinishedRefresh, setOnlyFinishedRefresh] = useState(() => readOnlyFinishedPreference('all'))
  const [updatingRefreshSettingKey, setUpdatingRefreshSettingKey] = useState<string | null>(null)
  const [removingBookKeys, setRemovingBookKeys] = useState<Set<string>>(() => new Set())
  const shelfModalOriginRef = useRef<HTMLElement | null>(null)
  const hadShelfBookModalRef = useRef(false)
  const hasShelfBookModal = Boolean(managingItem || clearingCacheItem || detailItem || switchingItem || exportingItem)

  const openManageFromShelf = useCallback((item: BookshelfItem, triggerEl?: HTMLElement | null) => {
    shelfModalOriginRef.current = triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    dispatchShelfModal({ type: 'openManage', item })
  }, [])

  const openDetailFromShelf = useCallback((item: BookshelfItem, triggerEl?: HTMLElement | null) => {
    shelfModalOriginRef.current = triggerEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setDetailItem(item)
  }, [])

  useEffect(() => {
    const hadModal = hadShelfBookModalRef.current
    hadShelfBookModalRef.current = hasShelfBookModal
    if (!hadModal || hasShelfBookModal) return
    const originEl = shelfModalOriginRef.current
    shelfModalOriginRef.current = null
    if (!originEl || typeof window === 'undefined') return
    const frame = window.requestAnimationFrame(() => {
      if (!originEl.isConnected) return
      if (document.querySelector('m3e-dialog[open]')) return
      const active = document.activeElement
      if (!active || active === document.body || active === document.documentElement) {
        originEl.focus({ preventScroll: true })
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [hasShelfBookModal])

  const sourceNameById = useMemo(
    () => new Map(sources.map(s => [s.id, s.name])),
    [sources],
  )

  const handleViewModeChange = (next: ShelfViewMode) => {
    setViewMode(next)
    try {
      localStorage.setItem(SHELF_VIEW_MODE_KEY, next)
    } catch {
      // ignore
    }
  }

  const load = useCallback(async () => {
    try {
      const [list, groupList] = await Promise.all([
        api.bookshelf(),
        api.bookGroups(),
      ])
      list.forEach(curr => {
        const key = `${curr.sourceId}\u0000${curr.bookUrl}`
        const prevState = previousStateRef.current.get(key)
        const hadCacheTask = prevState === 'pending' || prevState === 'caching'
        if (hadCacheTask && curr.cacheState === 'ready') {
          toast.success(t('shelf.allCachedDone', '《{{name}}》全本离线缓存完成（共 {{count}} 章）', { name: curr.name, count: curr.cachedChapters }))
        } else if (hadCacheTask && curr.cacheState === 'failed') {
          toast.warning(t('shelf.cacheInterrupted', '《{{name}}》缓存中断：{{error}}', { name: curr.name, error: curr.cacheError || t('reader.incomplete', '未全部完成') }))
        }
        previousStateRef.current.set(key, curr.cacheState)
      })
      setItems(list)
      setShelfLoaded(true)
      saveShelfSnapshot(list)
      setGroups(groupList)
      setDetailItem(current => current
        ? list.find(item => item.sourceId === current.sourceId && item.bookUrl === current.bookUrl) ?? null
        : null)
    } catch (error) {
      const snapshot = getShelfSnapshot()
      if (snapshot) {
        setItems(snapshot as BookshelfItem[])
        setShelfLoaded(true)
        setMessage(t('shelf.offlineSnapshot', '服务器暂时不可用，正在显示本地书架快照'))
      } else {
        setMessage(error instanceof Error ? error.message : t('shelf.cannotLoad', '无法载入书架'))
      }
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const applyRefreshStatus = useCallback((status: BookshelfRefreshStatus) => {
    const wasRunning = refreshWasRunningRef.current
    setRefreshStatus(status)
    if (status.state === 'running') {
      refreshWasRunningRef.current = true
      return
    }
    if (!wasRunning) return

    refreshWasRunningRef.current = false
    void load()
    if (status.total === 0) {
      toast.info(t('shelf.refreshNoEligible', '当前范围内没有可刷新的在线书籍'))
      return
    }
    const newChapters = status.items.reduce((total, item) => total + Math.max(0, item.newChapters), 0)
    if (status.failed > 0) {
      toast.warning(t('shelf.refreshFinishedPartial', '目录刷新完成：成功 {{success}} 本，失败 {{failed}} 本，新增 {{chapters}} 章', {
        success: status.succeeded,
        failed: status.failed,
        chapters: newChapters,
      }))
    } else {
      toast.success(t('shelf.refreshFinished', '目录刷新完成：更新 {{count}} 本，新增 {{chapters}} 章', {
        count: status.succeeded,
        chapters: newChapters,
      }))
    }
  }, [load, t])

  useEffect(() => {
    let active = true
    void api.bookshelfRefreshStatus().then(status => {
      if (active) applyRefreshStatus(status)
    }).catch(() => undefined)
    return () => { active = false }
  }, [applyRefreshStatus])

  useEffect(() => {
    if (refreshStatus?.state !== 'running') return
    let active = true
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        const status = await api.bookshelfRefreshStatus()
        if (active) applyRefreshStatus(status)
      } catch {
        // continue next tick
      } finally {
        polling = false
      }
    }
    const timer = window.setInterval(() => void poll(), SHELF_REFRESH_POLL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [applyRefreshStatus, refreshStatus?.state])

  useEffect(() => {
    setOnlyFinishedRefresh(readOnlyFinishedPreference(selectedGroup))
  }, [selectedGroup])

  const setOnlyFinished = (value: boolean) => {
    setOnlyFinishedRefresh(value)
    saveOnlyFinishedPreference(selectedGroup, value)
  }

  const refreshBooks = async (targets: BookshelfRefreshTarget[], { onlyFinished = onlyFinishedRefresh, concurrency = 9 } = {}) => {
    if (refreshStarting || refreshStatus?.state === 'running') return
    if (targets.length === 0) {
      toast.info(t('shelf.refreshNothingSelected', '当前没有可刷新的书籍'))
      return
    }
    refreshWasRunningRef.current = true
    setRefreshStarting(true)
    try {
      const status = await api.refreshBookshelf({
        books: targets.map(({ sourceId, bookUrl }) => ({ sourceId, bookUrl })),
        onlyFinished,
        concurrency,
      })
      applyRefreshStatus(status)
    } catch (error) {
      refreshWasRunningRef.current = false
      toast.error(error instanceof Error ? error.message : t('shelf.refreshStartFailed', '无法开始刷新书架'))
    } finally {
      setRefreshStarting(false)
    }
  }

  const setCanUpdate = async (item: BookshelfItem, canUpdate: boolean) => {
    const key = `${item.sourceId}\u0000${item.bookUrl}`
    setUpdatingRefreshSettingKey(key)
    try {
      const updated = await api.setBookshelfCanUpdate(item.sourceId, item.bookUrl, canUpdate)
      setItems(values => values.map(value => value.sourceId === updated.sourceId && value.bookUrl === updated.bookUrl ? updated : value))
      dispatchShelfModal({ type: 'updateItem', item: updated })
      toast.success(canUpdate
        ? t('shelf.resumeUpdatesSuccess', '已恢复《{{name}}》的目录更新', { name: item.name })
        : t('shelf.pauseUpdatesSuccess', '已停止《{{name}}》的目录更新', { name: item.name }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('shelf.updateRefreshSettingFailed', '更新目录设置失败'))
    } finally {
      setUpdatingRefreshSettingKey(null)
    }
  }

  const openUploadDialog = (files?: FileList | File[]) => {
    if (files && files.length > 0) {
      setPendingDropFiles(Array.from(files))
    } else {
      setPendingDropFiles(undefined)
    }
    setUploadModalOpen(true)
  }

  const caching = items.some(hasCacheTask)
  const cachingRef = useRef(caching)
  cachingRef.current = caching
  const pollGraceRef = useRef(0)

  useEffect(() => {
    if (!caching && Date.now() > pollGraceRef.current) return
    const timer = window.setInterval(() => {
      if (!cachingRef.current && Date.now() > pollGraceRef.current) {
        window.clearInterval(timer)
        return
      }
      void load()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [caching, load])

  useEffect(() => {
    dispatchShelfModal({ type: 'syncSnapshot', items })
  }, [items])

  const remove = async (item: BookshelfItem): Promise<boolean> => {
    const confirmed = await confirmDialog({
      title: t('shelf.removeFromShelfTitle', '移出书架'),
      message: t('shelf.removeFromShelfConfirmDetailed', '移出“{{name}}”将清除书架、阅读进度和缓存封面，确定继续吗？', { name: item.name }),
      confirmLabel: t('shelf.removeAction', '移出'),
      tone: 'danger',
    })
    if (!confirmed) return false
    const itemKey = shelfItemKey(item)
    setRemovingBookKeys(prev => {
      if (prev.has(itemKey)) return prev
      const next = new Set(prev)
      next.add(itemKey)
      return next
    })
    try {
      await api.removeFromBookshelf(item.sourceId, item.bookUrl)
      setItems(values => values.filter(value => value.sourceId !== item.sourceId || value.bookUrl !== item.bookUrl))
      toast.info(t('shelf.bookRemoved', '《{{name}}》已移出书架', { name: item.name }))
      void load()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('shelf.removeFailed', '移出失败'))
      return false
    } finally {
      setRemovingBookKeys(prev => {
        if (!prev.has(itemKey)) return prev
        const next = new Set(prev)
        next.delete(itemKey)
        return next
      })
    }
  }

  const cache = async (item: BookshelfItem, chapterConcurrency?: number): Promise<boolean> => {
    try {
      await api.cacheBookshelfBook(item.sourceId, item.bookUrl, chapterConcurrency)
      pollGraceRef.current = Date.now() + CACHE_POLL_GRACE_MS
      setItems(values => values.map(value => value.sourceId === item.sourceId && value.bookUrl === item.bookUrl ? { ...value, cacheState: 'caching', cacheError: undefined } : value))
      previousStateRef.current.set(`${item.sourceId}\u0000${item.bookUrl}`, 'caching')
      toast.info(chapterConcurrency == null
        ? t('shelf.addedToCacheQueue', { name: item.name, defaultValue: `已加入离线缓存队列：《${item.name}》` })
        : t('shelf.addedToCacheQueueWithConcurrency', { name: item.name, count: chapterConcurrency, defaultValue: `《${item.name}》已按 ${chapterConcurrency} 并发加入缓存队列` }))
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('shelf.cannotStartCache', '无法开始缓存'))
      return false
    }
  }

  const cancelCache = async (item: BookshelfItem) => {
    try {
      await api.cancelBookCache(item.sourceId, item.bookUrl)
      setItems(values => values.map(value => value.sourceId === item.sourceId && value.bookUrl === item.bookUrl ? { ...value, cacheState: 'failed', cacheError: t('shelf.cacheErrorCancelled', '已取消缓存') } : value))
      previousStateRef.current.set(`${item.sourceId}\u0000${item.bookUrl}`, 'failed')
      toast.info(t('shelf.cacheCancelled', '已取消《{{name}}》的离线缓存', { name: item.name }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('shelf.cancelCacheFailed', '取消缓存失败'))
    }
  }

  const clearCache = async (item: BookshelfItem, scope: ClearCacheScope) => {
    setClearingCache(true)
    setClearingScope(scope)
    const failedParts: string[] = []
    try {
      for (const step of stepsForScope(scope)) {
        try {
          if (step === 'content') await api.clearBookCacheData(item.sourceId, item.bookUrl)
          else await clearOfflineBook(item.sourceId, item.bookUrl)
        } catch {
          failedParts.push(step === 'content' ? '正文缓存' : '本机离线正文')
        }
      }
    } finally {
      setClearingCache(false)
      setClearingScope(null)
      dispatchShelfModal({ type: 'closeClearCacheScope' })
    }
    if (failedParts.length === 0) toast.success(t('shelf.clearCacheSuccess', '《{{name}}》缓存已清除', { name: item.name }))
    else toast.warning(t('shelf.clearCachePartial', '《{{name}}》部分缓存未清除：{{parts}}', { name: item.name, parts: failedParts.join('、') }))
    void load()
  }

  const handleSwitchShelfSource = async (chosen: { result: SearchResult; chapters: Chapter[]; targetChapterIndex: number }) => {
    const target = switchingItem
    if (!target) return
    const details = await api.details(chosen.result.sourceId, chosen.result.bookUrl, {
      name: chosen.result.name || target.name,
      author: chosen.result.author || target.author,
      tocUrl: chosen.result.tocUrl,
      bookKind: chosen.result.bookKind || target.bookKind,
      variables: parseBookVariables(target.variable),
    })
    const fallbackCover = details.coverUrl?.trim() ||
      chosen.result.coverUrl?.trim() ||
      target.alternateSources?.find(s => s.coverUrl?.trim())?.coverUrl?.trim()

    await api.switchBookshelfSource({
      oldSourceId: target.sourceId,
      oldBookUrl: target.bookUrl,
      book: {
        sourceId: details.sourceId,
        bookUrl: chosen.result.bookUrl,
        name: cleanTitle(details.name?.trim() || target.name) || target.name,
        author: cleanAuthor(details.author?.trim() || target.author) || target.author,
        tocUrl: details.tocUrl,
        coverUrl: fallbackCover || undefined,
        groupName: target.groupName,
        catalogChapters: chosen.chapters.length,
      },
      alternateSources: target.alternateSources,
    })
    setSwitchingItem(current =>
      current && current.sourceId === target.sourceId && current.bookUrl === target.bookUrl
        ? null
        : current,
    )
    await load()
  }

  const setCompleted = async (item: BookshelfItem, completed: boolean) => {
    try {
      const updated = await api.setBookshelfCompleted(item.sourceId, item.bookUrl, completed)
      setItems(values => values.map(value => value.sourceId === item.sourceId && value.bookUrl === item.bookUrl ? updated : value))
      toast.success(completed ? `已将《${item.name}》标记为已读` : `已将《${item.name}》恢复为在读`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新阅读状态失败')
    }
  }

  const cacheStatusMeta = (item: BookshelfItem): { label: string; tone: M3TagTone } | null => {
    if (isLocalBook(item)) {
      const count = item.cachedChapters || item.totalChapters || 0
      return count > 0 ? { label: `${count} 章`, tone: 'neutral' } : null
    }
    if (item.cacheState === 'pending') return { label: '缓存排队', tone: 'primary' }
    if (item.cacheState === 'caching') {
      const pct = Math.min(100, Math.round((item.cachedChapters / Math.max(1, item.totalChapters || 1)) * 100))
      return { label: `缓存 ${pct}%`, tone: 'primary' }
    }
    if (item.cacheState === 'ready') return { label: `已缓存 ${item.cachedChapters}`, tone: 'success' }
    if (item.cacheState === 'failed') return { label: `缓存中断 ${item.cachedChapters}/${item.totalChapters || '?'}`, tone: 'error' }
    if (item.cacheState === 'paused') return { label: `已暂停 ${item.cachedChapters}/${item.totalChapters || '?'}`, tone: 'warning' }
    if (item.cachedChapters > 0) return { label: `已缓存 ${item.cachedChapters}/${item.totalChapters || item.catalogChapters || '?'}`, tone: 'neutral' }
    return null
  }

  const groupFilteredItems = useMemo(() => {
    if (selectedGroup === 'all') return items
    if (selectedGroup === '__ungrouped__') return items.filter(i => !i.groupName)
    return items.filter(i => i.groupName === selectedGroup)
  }, [items, selectedGroup])

  const visibleItems = useMemo(() => {
    const byStatus = statusFilter === 'all'
      ? groupFilteredItems
      : statusFilter === 'attention'
        ? groupFilteredItems.filter(needsShelfAttention)
        : statusFilter === 'finished'
          ? groupFilteredItems.filter(i => i.isReadFinished)
          : statusFilter === 'reading'
            ? groupFilteredItems.filter(i => i.isReading)
            : groupFilteredItems.filter(i => i.isUnread)

    const kw = searchQuery.trim().toLowerCase()
    const filtered = !kw
      ? byStatus
      : byStatus.filter(item => {
          const srcName = sourceNameById.get(item.sourceId) || item.sourceId
          return (
            item.name.toLowerCase().includes(kw) ||
            (item.author || '').toLowerCase().includes(kw) ||
            srcName.toLowerCase().includes(kw) ||
            (item.latestChapterTitle || '').toLowerCase().includes(kw)
          )
        })

    return [...filtered].sort((a, b) => {
      if (sortMode === 'name') return a.name.localeCompare(b.name, 'zh-CN')
      if (sortMode === 'latestUpdate') return (b.latestChapterTime || 0) - (a.latestChapterTime || 0)
      if (sortMode === 'progress') {
        const pa = (a.catalogChapters || a.totalChapters) > 0 ? ((a.chapterIndex ?? -1) + 1) / (a.catalogChapters || a.totalChapters) : 0
        const pb = (b.catalogChapters || b.totalChapters) > 0 ? ((b.chapterIndex ?? -1) + 1) / (b.catalogChapters || b.totalChapters) : 0
        return pb - pa
      }
      return (b.lastReadAt || 0) - (a.lastReadAt || 0)
    })
  }, [groupFilteredItems, statusFilter, searchQuery, sortMode, sourceNameById])

  const refreshStatusByBook = useMemo(
    () => new Map((refreshStatus?.items ?? []).map(item => [`${item.sourceId}\u0000${item.bookUrl}`, item])),
    [refreshStatus],
  )

  const visibleRefreshableItems = useMemo(
    () => visibleItems.filter(item => canRefreshBook(item) && (!onlyFinishedRefresh || item.isReadFinished)),
    [onlyFinishedRefresh, visibleItems],
  )

  const refreshRunning = refreshStarting || refreshStatus?.state === 'running'
  const refreshableBookKeys = useMemo(
    () => new Set(items.filter(canRefreshBook).map(item => `${item.sourceId}\u0000${item.bookUrl}`)),
    [items],
  )

  const groupCounts = useMemo(() => {
    let ungrouped = 0
    items.forEach(i => { if (!i.groupName) ungrouped++ })
    return { ungrouped, all: items.length }
  }, [items])

  const statusCounts = useMemo(() => ({
    all: groupFilteredItems.length,
    unread: groupFilteredItems.filter(i => i.isUnread).length,
    reading: groupFilteredItems.filter(i => i.isReading).length,
    finished: groupFilteredItems.filter(i => i.isReadFinished).length,
    attention: groupFilteredItems.filter(needsShelfAttention).length,
  }), [groupFilteredItems])

  const shelfMetrics = useMemo(() => ({
    total: items.length,
    reading: items.filter(item => item.isReading).length,
    finished: items.filter(item => item.isReadFinished).length,
    unread: items.filter(item => item.isUnread).length,
    cached: items.filter(item => item.cacheState === 'ready' || isLocalBook(item)).length,
    updated: items.filter(item => item.lastCheckCount > 0).length,
    interrupted: items.filter(needsShelfAttention).length,
  }), [items])

  const continueReading = useMemo(
    () => [...items]
      .filter(item => item.isReading && !item.isReadFinished)
      .sort((a, b) => b.lastReadAt - a.lastReadAt)
      .slice(0, 3),
    [items],
  )

  useEffect(() => {
    if (!shelfLoaded) return
    onShelfItemsChange(items)
  }, [items, onShelfItemsChange, shelfLoaded])

  useEffect(() => {
    onRefreshRunningChange(refreshStatus?.state === 'running')
  }, [onRefreshRunningChange, refreshStatus?.state])

  const toggleSelectKey = (key: string) => {
    setSelectedKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const getSelectedBookKeys = () => Array.from(selectedKeys).map(k => {
    const [sourceId, bookUrl] = k.split('\u0000')
    return { sourceId, bookUrl }
  })

  const handleBatchMoveGroup = async (targetGroup: string | null) => {
    const keys = getSelectedBookKeys()
    if (keys.length === 0) return
    try {
      await api.batchBookshelf({ action: 'move_group', items: keys, targetGroup: targetGroup ?? '' })
      toast.success(targetGroup ? `已将 ${keys.length} 本移至「${targetGroup}」` : `已将 ${keys.length} 本移至「未分组」`)
      setSelectedKeys(new Set())
      setBatchMode(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量移动失败')
    }
  }

  const handleBatchMarkCompleted = async (completed: boolean) => {
    const keys = getSelectedBookKeys()
    if (keys.length === 0) return
    try {
      await api.batchBookshelf({ action: 'mark_completed', items: keys, completed })
      toast.success(completed ? `已将 ${keys.length} 本标为已读` : `已将 ${keys.length} 本标为在读`)
      setSelectedKeys(new Set())
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量更新阅读状态失败')
    }
  }

  const handleBatchDelete = async () => {
    const keys = getSelectedBookKeys()
    if (keys.length === 0) return
    const confirmed = await confirmDialog({
      title: '批量移出书架',
      message: `确定将选中的 ${keys.length} 本书籍移出书架吗？将清除阅读进度与离线缓存。`,
      confirmLabel: '移出',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.batchBookshelf({ action: 'delete', items: keys })
      toast.info(`已移出 ${keys.length} 本书籍`)
      setSelectedKeys(new Set())
      setBatchMode(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量移出失败')
    }
  }

  const handleBatchReclean = async () => {
    const keys = getSelectedBookKeys()
    if (keys.length === 0) return
    try {
      const res = await api.batchRecleanBookCache(keys)
      toast.success(`批量重洗完成，共处理 ${res.totalRecleaned} 章`)
      setSelectedKeys(new Set())
      setBatchMode(false)
      if (res.totalRecleaned > 0) {
        await load()
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量重洗失败')
    }
  }

  return (
    <div
      className={dragOver ? 'legado-dropzone-active m3-stack' : 'm3-stack'}
      style={{ gap: 16, borderRadius: 16 }}
      onDragOver={e => {
        if (uploadModalOpen) return
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={e => {
        if (uploadModalOpen) return
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false)
      }}
      onDrop={e => {
        if (uploadModalOpen) return
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) openUploadDialog(e.dataTransfer.files)
      }}
    >
            <div className="lgw-view-toolbar">
        <div className="lgw-view-toolbar-left">
          <M3eSearchBar
            className="lgw-search-bar"
            clearable
            clearLabel="清空"
            onClear={() => setSearchQuery('')}
          >
            <M3eIcon slot="leading" variant="rounded" name="search" />
            <input
              slot="input"
              type="text"
              aria-label="筛选书名、作者或书源"
              placeholder="书名、作者或书源"
              value={searchQuery}
              autoComplete="off"
              onChange={event => setSearchQuery(event.currentTarget.value)}
            />
          </M3eSearchBar>

          <M3eFilterChipSet aria-label="阅读状态筛选" className="lgw-filter-chip-strip">
            {(
              [
                ['all', '全部', statusCounts.all],
                ['reading', '在读', statusCounts.reading],
                ['unread', '未读', statusCounts.unread],
                ['finished', '已读', statusCounts.finished],
                ...(statusCounts.attention > 0 || statusFilter === 'attention'
                  ? [['attention', '需处理', statusCounts.attention] as const]
                  : []),
              ] as ReadonlyArray<readonly ['all' | 'unread' | 'reading' | 'finished' | 'attention', string, number]>
            ).map(([key, label, count]) => (
              <M3eFilterChip
                key={key}
                selected={statusFilter === key}
                onBeforeInput={e => e.preventDefault()}
                onClick={() => setStatusFilter(key)}
              >
                {`${label} (${count})`}
              </M3eFilterChip>
            ))}
          </M3eFilterChipSet>

          <GroupMenuButton
            allLabel="全部分组"
            totalCount={groupCounts.all}
            selected={selectedGroup === 'all' ? '' : selectedGroup}
            onSelect={val => setSelectedGroup(val === '' ? 'all' : val)}
            options={[
              ...groups.map(g => ({ value: g.name, label: g.name, count: g.bookCount })),
              ...(groupCounts.ungrouped > 0 || selectedGroup === '__ungrouped__'
                ? [{ value: '__ungrouped__', label: '未分组', count: groupCounts.ungrouped }]
                : []),
            ]}
          />
        </div>

        <div className="lgw-view-toolbar-actions">
<span
            className="m3-split-button-root"
            style={{ display: 'inline-flex', alignItems: 'center', position: 'relative' }}
          >
            <M3eSplitButton variant="tonal">
              <M3eButton
                slot="leading-button"
                                loading={refreshRunning}
                disabled={refreshRunning}
                onClick={e => {
                  if (e.defaultPrevented || refreshRunning || refreshRunning) return
                  if (visibleRefreshableItems.length === 0) {
                    toast.info(t('shelf.refreshNothingSelected', '当前没有可刷新的书籍'))
                    return
                  }
                  void refreshBooks(visibleItems)
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <M3eIcon slot="icon" variant="rounded" name="refresh" />
                {refreshRunning
                  ? `${refreshStatus?.completed ?? 0}/${refreshStatus?.total ?? 0}`
                  : onlyFinishedRefresh
                    ? '更新已读完'
                    : '更新目录'}
              </M3eButton>
              <M3eIconButton
                slot="trailing-button"
                aria-label="更新选项"
                disabled={refreshRunning}
              >
                <M3eIcon variant="rounded" name="keyboard_arrow_down" />
                <M3eMenuTrigger htmlFor={updateMenuId} />
              </M3eIconButton>
            </M3eSplitButton>
            <M3eMenu id={updateMenuId} positionX="before" positionY="below" aria-label="更新目录与分组选项">
              {(
                [
                  {
                    key: 'only-finished',
                    label: `${onlyFinishedRefresh ? '✓ ' : ''}仅更新已读完`,
                    onClick: () => setOnlyFinished(!onlyFinishedRefresh),
                  },
                  {
                    key: 'import-books',
                    label: '导入本地书籍',
                    icon: <M3eIcon variant="rounded" name="upload" />,
                    onClick: () => openUploadDialog(),
                  },
                  {
                    key: 'manage-groups',
                    label: '管理分组',
                    icon: <M3eIcon variant="rounded" name="folder" />,
                    onClick: () => setManagingGroups(true),
                  },
                ] as Array<{
                  key: string
                  label: string
                  icon?: ReactNode
                  danger?: boolean
                  disabled?: boolean
                  dividerBefore?: boolean
                  onClick: () => void
                }>
              ).map(item => (
                <Fragment key={item.key}>
                  {item.dividerBefore ? <M3eMenuGap /> : null}
                  <M3eMenuItem
                    disabled={item.disabled}
                    className={item.danger ? 'm3-menu-item-danger' : undefined}
                    onClick={() => {
                      if (!item.disabled) item.onClick()
                    }}
                  >
                    {item.icon ? (
                      <span slot="icon" className="m3-menu-item-icon">
                        {item.icon}
                      </span>
                    ) : null}
                    {item.label}
                  </M3eMenuItem>
                </Fragment>
              ))}
            </M3eMenu>
          </span>
          <M3eButton variant="tonal" type="button" className="lgw-sort-menu-btn" aria-label="排序方式">
            <M3eIcon slot="icon" variant="rounded" name="sort" />
            {({ lastRead: '最近阅读', latestUpdate: '最近更新', progress: '阅读进度', name: '书名排序' } as Record<ShelfSortMode, string>)[sortMode] || '排序'}
            <M3eMenuTrigger htmlFor={sortMenuId} />
            <M3eIcon slot="trailing-icon" variant="rounded" name="keyboard_arrow_down" />
          </M3eButton>
          <M3eMenu id={sortMenuId} positionX="before" positionY="below" aria-label="排序方式">
            {(
              [
                { value: 'lastRead', label: '最近阅读' },
                { value: 'latestUpdate', label: '最近更新' },
                { value: 'progress', label: '阅读进度' },
                { value: 'name', label: '书名排序' },
              ] as Array<{ value: ShelfSortMode; label: string }>
            ).map(opt => (
              <M3eMenuItem key={opt.value} onClick={() => setSortMode(opt.value)}>
                {opt.value === sortMode ? <M3eIcon slot="icon" variant="rounded" name="check" /> : null}
                {opt.label}
              </M3eMenuItem>
            ))}
          </M3eMenu>

          <M3eSegmentedButton aria-label="视图切换" className="lgw-shelf-view-switch" hideSelectionIndicator>
            <M3eButtonSegment
              value="grid"
              aria-label="网格视图"
              checked={viewMode === 'grid'}
              onBeforeInput={e => e.preventDefault()}
              onClick={() => { if (viewMode !== 'grid') handleViewModeChange('grid') }}
            >
              <M3eIcon slot="icon" variant="rounded" name="grid_view" />
            </M3eButtonSegment>
            <M3eButtonSegment
              value="list"
              aria-label="列表视图"
              checked={viewMode === 'list'}
              onBeforeInput={e => e.preventDefault()}
              onClick={() => { if (viewMode !== 'list') handleViewModeChange('list') }}
            >
              <M3eIcon slot="icon" variant="rounded" name="format_list_bulleted" />
            </M3eButtonSegment>
          </M3eSegmentedButton>
          <M3eButton
            variant={batchMode ? 'filled' : 'tonal'}
            type="button"
            aria-label={batchMode ? '完成批量选择' : '批量管理书籍'}
            onClick={() => {
              if (batchMode) {
                setBatchMode(false)
                setSelectedKeys(new Set())
              } else {
                setBatchMode(true)
              }
            }}
          >
            <M3eIcon slot="icon" variant="rounded" name={batchMode ? 'check' : 'format_list_bulleted'} />
            {batchMode ? '完成' : '批量'}
          </M3eButton>
        </div>
      </div>

      {/* High-Signal Bookshelf Overview Tiles */}
      {/* Bento KPI cards (BotGateway overview style) */}
      {items.length > 0 && (
        <section className="lgw-bento-kpi" aria-label="书架概览">
          <LgwKpiCard
            label={`藏书 · ${groups.length} 分组`}
            value={shelfMetrics.total}
            icon="menu_book"
            shape="4-leaf-clover"
            tone="primary"
            meta={<><span className="lgw-kpi-badge on">藏书 {shelfMetrics.total}</span><span>未读 {shelfMetrics.unread} 本</span></>}
            onClick={() => { setSelectedGroup('all'); setStatusFilter('all'); setSearchQuery('') }}
          />
          <LgwKpiCard
            label="在读"
            value={shelfMetrics.reading}
            icon="import_contacts"
            shape="9-sided-cookie"
            tone="secondary"
            meta={<><span className="lgw-kpi-badge on">在读 {shelfMetrics.reading}</span><span>已读 {shelfMetrics.finished} 本</span></>}
            onClick={() => setStatusFilter(statusFilter === 'reading' ? 'all' : 'reading')}
          />
          <LgwKpiCard
            label="已全本离线"
            value={shelfMetrics.cached}
            icon="cloud_download"
            shape="4-sided-cookie"
            tone="tertiary"
            meta={<><span className={shelfMetrics.cached > 0 ? "lgw-kpi-badge on" : "lgw-kpi-badge off"}>{shelfMetrics.cached > 0 ? "可离线" : "未缓存"}</span><span>全本离线可读</span></>}
          />
          <LgwKpiCard
            label={shelfMetrics.interrupted > 0 ? '需处理异常' : (shelfMetrics.updated > 0 ? '有新章节' : '未读')}
            value={shelfMetrics.interrupted > 0 ? shelfMetrics.interrupted : (shelfMetrics.updated > 0 ? shelfMetrics.updated : shelfMetrics.unread)}
            icon={shelfMetrics.interrupted > 0 ? 'warning' : 'schedule'}
            shape="flower"
            tone="origin"
            meta={<span>{shelfMetrics.interrupted > 0 ? '点击查看异常书籍' : shelfMetrics.updated > 0 ? '有目录更新' : '点击筛出未读'}</span>}
            onClick={() => {
              if (shelfMetrics.interrupted > 0) {
                setStatusFilter(statusFilter === 'attention' ? 'all' : 'attention')
              } else {
                setStatusFilter(statusFilter === 'unread' ? 'all' : 'unread')
              }
            }}
          />
        </section>
      )}

      {/* Continue Reading Strip */}
      {/* Continue Reading Strip (horizontal scroll on mobile) */}
      {continueReading.length > 0 && !batchMode && (
        <div className="lgw-continue-section">
          <div className="lgw-section-head">
            <span className="lgw-section-title">继续阅读</span>
          </div>
          <div className="lgw-continue-grid">
            {continueReading.map(item => {
              const total = item.catalogChapters || item.totalChapters || 0
              const current = total > 0 ? Math.min(total, (item.chapterIndex ?? 0) + 1) : 0
              const pct = total > 0 ? Math.round((current / total) * 100) : 0
              return (
                <M3eCard
                  key={`${item.sourceId}\u0000${item.bookUrl}`}
                  variant="filled"
                  className="lgw-continue-card"
                  style={{ cursor: 'pointer' }}
                  onClick={e => {
                    if (isShelfInteractiveTarget(e)) return
                    onOpenBook(item)
                  }}
                >
                  <div className="lgw-continue-body">
                    <div className="lgw-continue-cover legado-cover-frame">
                      <BookCover coverKey={item.coverKey} coverUrl={item.coverUrl} name={item.name} />
                    </div>
                    <div className="m3-stack" style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <span className="m3-title-sm m3-truncate">{item.name}</span>
                      <span className="m3-body-xs m3-muted m3-truncate">
                        {current > 0 ? `第 ${current}/${total || '?'} 章` : '未开始'}
                        {total > 0 ? ` · ${pct}%` : ''}
                        {item.author ? ` · ${item.author}` : ''}
                      </span>
                      {total > 0 && (
                        <M3eLinearProgressIndicator
                          variant="flat"
                          mode="determinate"
                          value={pct}
                          max={100}
                          style={{ width: '100%', '--m3e-linear-progress-indicator-thickness': '3px' } as CSSProperties}
                        />
                      )}
                    </div>
                    <M3eIcon variant="rounded" name="chevron_right" />
                  </div>
                </M3eCard>
              )
            })}
          </div>
        </div>
      )}

      <AutomationCenter
        items={items}
        refreshStatus={refreshStatus}
        onOpenBook={item => openManageFromShelf(item)}
        onOpenTasks={onOpenTasks}
      />

      {/* Group Chips + Search/Sort/View Controls */}
      

      {message && (
        <M3eCallout variant="tertiary" role="status">
          <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
          {message}
        </M3eCallout>
      )}

      {refreshStatus &&
        refreshStatus.total > 0 &&
        (refreshStatus.state === 'running' || refreshStatus.failed > 0) && (
          <M3eCard variant="outlined" className="m3-card">
            <div slot="content" className="m3-stack m3-gap-2">
              <div className="m3-between">
                <div className="m3-row">
                  <M3eIcon variant="rounded" name={refreshStatus.state === 'running' ? 'refresh' : 'monitor_heart'} className={refreshStatus.state === 'running' ? 'spin' : undefined} />
                  <span className="m3-title-sm">
                    {refreshStatus.state === 'running' ? '正在刷新目录' : '目录刷新完成'}
                  </span>
                </div>
                <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">{refreshStatus.completed} / {refreshStatus.total}</M3eBadge>
              </div>
              <M3eLinearProgressIndicator
                variant="wavy"
                mode="determinate"
                value={Math.round((refreshStatus.completed / Math.max(1, refreshStatus.total)) * 100)}
                max={100}
                style={{ width: '100%' }}
              />
              {refreshStatus.failed > 0 && (
                <div className="m3-stack m3-gap-1-5">
                  {refreshStatus.items
                    .filter(item => item.state === 'failed')
                    .map(item => (
                      <div key={`${item.sourceId}\u0000${item.bookUrl}`} className="m3-between m3-wrap">
                        <span
                          className="m3-body-xs m3-truncate"
                          style={{ color: 'var(--md-sys-color-error)', flex: 1 }}
                        >
                          {item.name}
                          {item.error ? `：${item.error}` : ''}
                        </span>
                        <M3eButton
                          variant="tonal"
                          size="extra-small"
                          type="button"
                          disabled={
                            refreshRunning || !refreshableBookKeys.has(`${item.sourceId}\u0000${item.bookUrl}`)
                          }
                          data-tone="danger"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (
                              e.defaultPrevented ||
                              refreshRunning ||
                              !refreshableBookKeys.has(`${item.sourceId}\u0000${item.bookUrl}`)
                            )
                              return
                            void refreshBooks([item], { onlyFinished: false, concurrency: 1 })
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<M3eIcon variant="rounded" name="refresh" />}
                          </span>
                          重试目录
                        </M3eButton>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </M3eCard>
        )}

      {/* Shelf Items */}
      {items.length === 0 && !message ? <LgwEmptyState
          icon="menu_book"
          shape="soft-burst"
          title={t('shelf.emptyTitle', '书架为空')}
          description="在找书页搜索并加入书架，或直接导入本地 TXT / EPUB 书籍。"
          action={
            <M3eButton variant="filled" type="button" onClick={() => openUploadDialog()}>
              <M3eIcon slot="icon" variant="rounded" name="upload" />
              导入本地书籍
            </M3eButton>
          }
        /> : visibleItems.length === 0 ? <LgwEmptyState
          icon="search"
          shape="4-leaf-clover"
          title={t('shelf.emptyFilterTitle', '无匹配书籍')}
          description="尝试清空搜索关键词或切换分组、阅读状态筛选。"
          action={
            <M3eButton variant="tonal" type="button" onClick={() => { setSearchQuery(''); setStatusFilter('all'); setSelectedGroup('all') }}>
              重置筛选
            </M3eButton>
          }
        /> : viewMode === 'list' ? <div className="m3-stack m3-gap-2-5">
          {visibleItems.map(item => {
            const itemKey = `${item.sourceId}\u0000${item.bookUrl}`
            const isSelected = selectedKeys.has(itemKey)
            const cacheMeta = cacheStatusMeta(item)
            const isCaching = item.cacheState === 'caching'
            const cachePct = Math.min(
              100,
              Math.round((item.cachedChapters / Math.max(1, item.totalChapters || 1)) * 100),
            )
            const readingTotal = item.catalogChapters || item.totalChapters || 0
            const readingChapter =
              readingTotal > 0
                ? item.isUnread && !item.isReadFinished
                  ? 0
                  : Math.min(readingTotal, item.chapterIndex == null ? 0 : item.chapterIndex + 1)
                : 0
            const readingPct = readingTotal > 0 ? Math.round((readingChapter / readingTotal) * 100) : 0
            const srcLabel = isLocalBook(item)
              ? '本地文件'
              : sourceNameById.get(item.sourceId) || item.sourceId
            const lastReadLabel = formatRelativeTime(item.lastReadAt)
            const lastUpdateLabel = formatRelativeTime(item.latestChapterTime)

            return (
              <M3eCard
                key={itemKey}
                variant="outlined"
                aria-label={batchMode ? `选择《${item.name}》` : `阅读《${item.name}》`}
                className={[
                  'lgw-entity-card',
                  'lgw-shelf-list-card',
                  isSelected && 'm3-card-selected',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={
                  {
                    cursor: 'pointer',
                    '--m3e-outlined-card-outline-color':
                      !isSelected && item.updateError ? 'var(--md-sys-color-error)' : undefined,
                  } as CSSProperties
                }
                onClick={e => {
                  const path = e.composedPath ? e.composedPath() : [e.target]
                  for (const n of path) {
                    if (n === e.currentTarget) break
                    if (n instanceof HTMLElement) {
                      if (
                        n.closest(
                          'm3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-slider, m3e-filter-chip, m3e-assist-chip',
                        ) ||
                        n.tagName === 'BUTTON' ||
                        n.tagName === 'INPUT' ||
                        (n.tagName === 'A' && n.getAttribute('href'))
                      )
                        return
                    }
                  }
                  if (batchMode) toggleSelectKey(itemKey)
                  else onOpenBook(item)
                }}
              >
                <div className="lgw-entity-header">
                  <div className="lgw-entity-title-row" style={{ alignItems: 'flex-start' }}>
                    {batchMode && (
                      <span onClick={e => e.stopPropagation()} style={{ paddingTop: 8 }}>
                        <M3eCheckbox
                          checked={isSelected}
                          onBeforeInput={e => e.preventDefault()}
                          aria-label={`选择《${item.name}》`}
                          onClick={e => {
                            if (e.defaultPrevented) return
                            toggleSelectKey(itemKey)
                          }}
                        />
                      </span>
                    )}
                    <div className="legado-cover-frame lgw-shelf-list-cover">
                      <BookCover coverKey={item.coverKey} coverUrl={item.coverUrl} name={item.name} />
                      <ShelfKindTag bookKind={item.bookKind} local={isLocalBook(item)} />
                    </div>
                    <div className="lgw-entity-names" style={{ gap: 4 }}>
                      <span className="lgw-entity-name">{item.name}</span>
                      <span className="lgw-entity-sub m3-truncate" title={`${item.author || '未知作者'} · ${srcLabel}`}>
                        {item.author || t('common.unknownAuthor', '未知作者')} · {srcLabel}
                      </span>
                      {item.latestChapterTitle && (
                        <span className="m3-body-xs m3-muted m3-truncate" title={item.latestChapterTitle}>
                          最新：{item.latestChapterTitle}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="lgw-entity-header-side">
                    {item.lastCheckCount > 0 && <StatusPill tone="primary">+{item.lastCheckCount} 新章</StatusPill>}
                    {item.updateError ? <StatusPill tone="error">更新失败</StatusPill> : item.isReading ? <StatusPill tone="on">在读</StatusPill> : null}
                  </div>
                </div>

                <div className="lgw-entity-body">
                  <M3eChipSet>
                    {item.groupName ? (
                      <M3eChip variant="elevated">
                        <M3eIcon slot="icon" variant="rounded" name="folder" />
                        {item.groupName}
                      </M3eChip>
                    ) : null}
                    {cacheMeta ? <M3eChip>{cacheMeta.label}</M3eChip> : null}
                    {item.canUpdate === false && !isLocalBook(item) ? <M3eChip>已停更</M3eChip> : null}
                  </M3eChipSet>
                  <div className="lgw-progress-row">
                    <M3eLinearProgressIndicator
                      variant={isCaching ? 'wavy' : 'flat'}
                      mode="determinate"
                      value={isCaching ? cachePct : (item.isReadFinished ? 100 : readingPct)}
                      max={100}
                      style={{ flex: 1, minWidth: 80, '--m3e-linear-progress-indicator-thickness': '3px' } as CSSProperties}
                    />
                    <span className="m3-body-xs m3-muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {item.isReadFinished
                        ? `已读完 (${readingTotal} 章)`
                        : readingTotal > 0
                          ? `${readingChapter}/${readingTotal} 章 · ${readingPct}%`
                          : '未开始'}
                      {lastReadLabel ? ` · ${lastReadLabel}` : lastUpdateLabel ? ` · 更于${lastUpdateLabel}` : ''}
                    </span>
                  </div>
                </div>

                <div className="lgw-entity-actions lgw-shelf-list-actions" onClick={e => e.stopPropagation()}>
                  {!batchMode && (
                    <>
                      <M3eButton variant="tonal" size="small" type="button" onClick={() => onOpenBook(item)}>
                        <M3eIcon slot="icon" variant="rounded" name="menu_book" />
                        {item.isReading ? '继续阅读' : '阅读'}
                      </M3eButton>
                      <div className="lgw-action-end">
                        <M3eIconButton
                          aria-label="书籍详情"
                          title="书籍详情"
                          onClick={e => openDetailFromShelf(item, e.currentTarget as HTMLElement)}
                        >
                          <M3eIcon variant="rounded" name="description" />
                        </M3eIconButton>
                        <M3eIconButton
                          aria-label="书籍管理"
                          title="书籍管理"
                          onClick={e => openManageFromShelf(item, e.currentTarget as HTMLElement)}
                        >
                          <M3eIcon variant="rounded" name="more_horiz" />
                        </M3eIconButton>
                      </div>
                    </>
                  )}
                </div>
              </M3eCard>
            )
          })}
        </div> : <div className="lgw-shelf-poster-grid">
          {visibleItems.map(item => {
            const cacheMeta = cacheStatusMeta(item)
            const isCaching = item.cacheState === 'caching'
            const cachePct = Math.min(
              100,
              Math.round((item.cachedChapters / Math.max(1, item.totalChapters || 1)) * 100),
            )
            const itemKey = `${item.sourceId}\u0000${item.bookUrl}`
            const isSelected = selectedKeys.has(itemKey)
            const refreshItemStatus = refreshStatusByBook.get(itemKey)
            const isRefreshingItem =
              refreshItemStatus?.state === 'queued' || refreshItemStatus?.state === 'running'
            const readingTotal = item.catalogChapters || item.totalChapters || 0
            const readingChapter =
              readingTotal > 0
                ? item.isUnread && !item.isReadFinished
                  ? 0
                  : Math.min(readingTotal, item.chapterIndex == null ? 0 : item.chapterIndex + 1)
                : 0
            const readingPct = readingTotal > 0 ? Math.round((readingChapter / readingTotal) * 100) : 0
            const srcLabel = isLocalBook(item) ? '本地' : sourceNameById.get(item.sourceId) || item.sourceId
            const timeLabel = formatRelativeTime(item.lastReadAt || item.latestChapterTime)
            const menuId = toDomId('lgw-shelf-poster-menu', itemKey)
            const groupMeta = item.groupName || srcLabel
            const cacheAlert = item.cacheState === 'paused' || item.cacheState === 'failed'
            const coverStatus = item.updateError
              ? { label: '更新异常', tone: 'error' as const }
              : cacheAlert || item.cacheState === 'pending'
                ? {
                    label:
                      item.cacheState === 'paused'
                        ? '缓存暂停'
                        : item.cacheState === 'pending'
                          ? '缓存排队'
                          : '缓存中断',
                    tone: (item.cacheState === 'pending' ? 'secondary' : 'error') as 'error' | 'secondary',
                  }
                : item.lastCheckCount > 0
                  ? {
                      label:
                        item.lastCheckCount >= 100 ? `+${item.lastCheckCount}` : `+${item.lastCheckCount} 新章`,
                      tone: 'primary' as const,
                    }
                  : item.isUnread && !item.isReadFinished
                    ? { label: '未读', tone: 'secondary' as const }
                    : null
            const compactCacheNote = isCaching
              ? `缓存 ${cachePct}%`
              : item.cacheState === 'paused'
                ? '已暂停'
                : item.cacheState === 'failed'
                  ? '中断'
                  : item.cacheState === 'pending'
                    ? '排队'
                    : null
            const subMeta = [item.groupName, srcLabel].filter(Boolean).join(' · ')

            return (
              <M3eCard
                key={itemKey}
                variant="outlined"
                className={[
                  'lgw-shelf-poster-card',
                  'lgw-entity-card',
                  isSelected && 'm3-card-selected',
                  'legado-book-card',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={
                  {
                    cursor: 'pointer',
                    '--m3e-outlined-card-outline-color':
                      !isSelected && item.updateError ? 'var(--md-sys-color-error)' : undefined,
                  } as CSSProperties
                }
                onClick={e => {
                  const path = e.composedPath ? e.composedPath() : [e.target]
                  for (const n of path) {
                    if (n === e.currentTarget) break
                    if (n instanceof HTMLElement) {
                      if (
                        n.closest(
                          'm3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-slider, m3e-filter-chip, m3e-assist-chip',
                        ) ||
                        n.tagName === 'BUTTON' ||
                        n.tagName === 'INPUT' ||
                        (n.tagName === 'A' && n.getAttribute('href'))
                      )
                        return
                    }
                  }
                  if (batchMode) toggleSelectKey(itemKey)
                  else onOpenBook(item)
                }}
              >
                <div className="lgw-shelf-poster-cover legado-cover-frame">
                  <BookCover coverKey={item.coverKey} coverUrl={item.coverUrl} name={item.name} />
                  <span className="lgw-shelf-poster-kind">
                    <ShelfKindTag bookKind={item.bookKind} local={isLocalBook(item)} />
                  </span>
                  {batchMode ? (
                    <span className="lgw-shelf-poster-check" onClick={e => e.stopPropagation()}>
                      <M3eCheckbox
                        checked={isSelected}
                        onBeforeInput={e => e.preventDefault()}
                        aria-label={`选择《${item.name}》`}
                        onClick={e => {
                          if (e.defaultPrevented) return
                          toggleSelectKey(itemKey)
                        }}
                      />
                    </span>
                  ) : coverStatus ? (
                    <span className={`lgw-shelf-poster-status ${coverStatus.tone}`}>
                      {coverStatus.label}
                    </span>
                  ) : null}
                  {isRefreshingItem && (
                    <div className="lgw-shelf-poster-loading">
                      <M3eLoadingIndicator
                        variant="uncontained"
                        aria-label="刷新中"
                        style={
                          {
                            '--m3e-loading-indicator-active-indicator-size': '22px',
                            '--m3e-loading-indicator-container-size': '22px',
                            width: '22px',
                            height: '22px',
                          } as CSSProperties
                        }
                      />
                    </div>
                  )}
                  {!batchMode && (
                    <span className="lgw-shelf-poster-more" onClick={e => e.stopPropagation()}>
                      <M3eIconButton
                        variant="filled"
                        size="extra-small"
                        aria-label={`更多《${item.name}》操作`}
                        title="更多操作"
                      >
                        <M3eIcon variant="rounded" name="more_horiz" />
                        <M3eMenuTrigger htmlFor={menuId} />
                      </M3eIconButton>
                      <M3eMenu id={menuId} positionX="before" positionY="above">
                        <M3eMenuItem onClick={() => openDetailFromShelf(item)}>
                          <M3eIcon slot="icon" variant="rounded" name="description" />
                          书籍详情
                        </M3eMenuItem>
                        <M3eMenuItem onClick={() => openManageFromShelf(item)}>
                          <M3eIcon slot="icon" variant="rounded" name="tune" />
                          书籍管理
                        </M3eMenuItem>
                        {!isLocalBook(item) && (item.alternateSources?.length ?? 0) > 0 ? (
                          <M3eMenuItem onClick={() => setSwitchingItem(item)}>
                            <M3eIcon slot="icon" variant="rounded" name="sync" />
                            换源
                          </M3eMenuItem>
                        ) : null}
                        <M3eMenuItem onClick={() => setExportingItem(item)}>
                          <M3eIcon slot="icon" variant="rounded" name="download" />
                          导出书籍
                        </M3eMenuItem>
                      </M3eMenu>
                    </span>
                  )}
                </div>

                <div className="lgw-shelf-poster-body">
                  <span className="lgw-shelf-poster-title" title={item.name}>{item.name}</span>
                  <span
                    className="lgw-shelf-poster-meta"
                    title={`${item.author || '未知作者'} · ${subMeta}`}
                  >
                    {item.author || '未知作者'}
                  </span>
                  <span className="lgw-shelf-poster-sub2" title={item.latestChapterTitle || subMeta}>
                    {item.latestChapterTitle ? `最新：${item.latestChapterTitle}` : groupMeta}
                  </span>
                  <div className="lgw-shelf-poster-progress">
                    <M3eLinearProgressIndicator
                      variant={isCaching ? 'wavy' : 'flat'}
                      mode="determinate"
                      value={isCaching ? cachePct : (item.isReadFinished ? 100 : readingPct)}
                      max={100}
                      style={{ width: '100%', '--m3e-linear-progress-indicator-thickness': '3px' } as CSSProperties}
                    />
                    <div className="lgw-shelf-poster-progress-meta">
                      <span>
                        {item.isReadFinished
                          ? '已读完'
                          : item.isUnread && !isCaching
                            ? '未读'
                            : readingTotal > 0
                              ? `${readingChapter}/${readingTotal}`
                              : '未读'}
                      </span>
                      <span title={cacheMeta?.label || undefined}>
                        {compactCacheNote || (timeLabel || `${readingPct}%`)}
                      </span>
                    </div>
                  </div>
                </div>

                {!batchMode && (
                  <div className="lgw-shelf-poster-actions" onClick={e => e.stopPropagation()}>
                    <M3eButton variant="tonal" size="small" type="button" onClick={() => onOpenBook(item)}>
                      <M3eIcon slot="icon" variant="rounded" name="menu_book" />
                      阅读
                    </M3eButton>
                  </div>
                )}
              </M3eCard>
            )
          })}
        </div>}

      {/* Floating Batch Toolbar */}
      {batchMode && (
        <M3eToolbar
          elevated
          className="legado-batch-affix"
          aria-label="批量操作栏"
          ref={(el: HTMLElement | null) => {
            if (!el) return
            const host = el as HTMLElement & { __batchClearanceBound?: boolean }
            if (host.__batchClearanceBound) return
            host.__batchClearanceBound = true
            const update = () => {
              if (!host.isConnected) return
              const r = host.getBoundingClientRect()
              if (r.height > 0)
                document.documentElement.style.setProperty(
                  '--legado-batch-toolbar-clearance',
                  Math.ceil(window.innerHeight - r.top + 16) + 'px',
                )
            }
            update()
            window.requestAnimationFrame(update)
            if (typeof ResizeObserver !== 'undefined') new ResizeObserver(update).observe(host)
            window.addEventListener('resize', update)
          }}
        >
          <div className="m3-batch-toolbar-actions">
            <M3eBadge className="m3-tag m3-tag-filled m3-tag-primary">已选 {selectedKeys.size} 本</M3eBadge>
            <M3eButton
              variant="text"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented) return
                if (selectedKeys.size === visibleItems.length && visibleItems.length > 0)
                  setSelectedKeys(new Set())
                else setSelectedKeys(new Set(visibleItems.map(i => `${i.sourceId}\u0000${i.bookUrl}`)))
              }}
            >
              {selectedKeys.size === visibleItems.length && visibleItems.length > 0 ? '取消全选' : '全选当前'}
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="extra-small"
              type="button"
              loading={refreshRunning}
              disabled={selectedKeys.size === 0 || refreshRunning}
              data-tone="neutral"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0 || refreshRunning || refreshRunning) return
                void refreshBooks(
                  visibleItems.filter(item => selectedKeys.has(`${item.sourceId}\u0000${item.bookUrl}`)),
                )
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="refresh" />}
              </span>
              更新目录
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="extra-small"
              type="button"
              disabled={selectedKeys.size === 0}
              data-tone="neutral"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0) return
                setBatchMoving(true)
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="bookmark" />}
              </span>
              移动分组
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="extra-small"
              type="button"
              disabled={selectedKeys.size === 0}
              data-tone="neutral"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0) return
                void handleBatchMarkCompleted(true)
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="check" />}
              </span>
              标为已读
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="extra-small"
              type="button"
              disabled={selectedKeys.size === 0}
              data-tone="neutral"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0) return
                void handleBatchMarkCompleted(false)
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="refresh" />}
              </span>
              标为在读
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="extra-small"
              type="button"
              disabled={selectedKeys.size === 0}
              data-tone="neutral"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0) return
                void handleBatchReclean()
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="tune" />}
              </span>
              重洗规则
            </M3eButton>
            <M3eButton
              variant="tonal"
              size="extra-small"
              type="button"
              disabled={selectedKeys.size === 0}
              data-tone="danger"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || selectedKeys.size === 0) return
                void handleBatchDelete()
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<M3eIcon variant="rounded" name="delete" />}
              </span>
              移出书架
            </M3eButton>
            <M3eButton
              variant="filled"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs m3-batch-toolbar-done"
              onClick={e => {
                if (e.defaultPrevented) return
                setBatchMode(false)
                setSelectedKeys(new Set())
              }}
            >
              完成
            </M3eButton>
          </div>
        </M3eToolbar>
      )}

      {detailItem && (
        <ShelfBookDetailModal
          key={`${detailItem.sourceId}\u0000${detailItem.bookUrl}`}
          item={detailItem}
          source={sources.find(source => source.id === detailItem.sourceId)}
          onShelfChanged={() => void load()}
          onClose={() => setDetailItem(null)}
          onRead={() => {
            const target = detailItem
            setDetailItem(null)
            onOpenBook(target)
          }}
          onManage={() => {
            const target = detailItem
            setDetailItem(null)
            dispatchShelfModal({ type: 'openManage', item: target })
          }}
        />
      )}

      {managingItem &&
        (() => {
          const managingItemKey = shelfItemKey(managingItem)
          return (
            <BookManageModal
              key={managingItemKey}
              item={managingItem}
              groups={groups}
              onClose={() => dispatchShelfModal({ type: 'closeManage', itemKey: managingItemKey })}
              onOpenDetail={() => {
                const target = managingItem
                dispatchShelfModal({ type: 'closeManage', itemKey: managingItemKey })
                setDetailItem(target)
              }}
              onExport={() => {
                const target = managingItem
                dispatchShelfModal({ type: 'closeManage', itemKey: managingItemKey })
                setExportingItem(target)
              }}
              onSwitchSource={() => {
                const target = managingItem
                dispatchShelfModal({ type: 'closeManage', itemKey: managingItemKey })
                setSwitchingItem(target)
              }}
              onCache={chapterConcurrency => cache(managingItem, chapterConcurrency)}
              onCancelCache={() => {
                void cancelCache(managingItem)
                dispatchShelfModal({
                  type: 'updateItem',
                  item: { ...managingItem, cacheState: 'failed', cacheError: '已取消缓存' },
                })
              }}
              onSetCanUpdate={canUpdate => setCanUpdate(managingItem, canUpdate)}
              updateSettingBusy={updatingRefreshSettingKey === managingItemKey}
              onToggleCompleted={() => setCompleted(managingItem, !managingItem.completed)}
              onUpdateInfo={updated => {
                setItems(values =>
                  values.map(v =>
                    v.sourceId === updated.sourceId && v.bookUrl === updated.bookUrl ? updated : v,
                  ),
                )
                dispatchShelfModal({ type: 'updateItem', item: updated })
                void load()
              }}
              onClearCache={() => dispatchShelfModal({ type: 'openClearCacheScope' })}
              removeBusy={removingBookKeys.has(managingItemKey)}
              onRemove={() => remove(managingItem)}
            />
          )
        })()}

      {clearingCacheItem && (
        <ClearCacheScopeModal
          item={clearingCacheItem}
          busy={clearingCache}
          busyScope={clearingScope}
          onClose={() => dispatchShelfModal({ type: 'closeClearCacheScope' })}
          onPick={scope => void clearCache(clearingCacheItem, scope)}
        />
      )}

      {switchingItem && (
        <SourceSwitchModal
          bookName={switchingItem.name}
          author={switchingItem.author}
          currentSourceId={switchingItem.sourceId}
          currentBookUrl={switchingItem.bookUrl}
          currentChapterIndex={switchingItem.chapterIndex}
          knownAlternateSources={switchingItem.alternateSources}
          onSwitch={handleSwitchShelfSource}
          onClose={() => setSwitchingItem(null)}
        />
      )}

      {exportingItem && <BookExportModal item={exportingItem} onClose={() => setExportingItem(null)} />}

      {managingGroups && (
        <GroupManageModal groups={groups} onClose={() => setManagingGroups(false)} onGroupsChanged={load} />
      )}

      {batchMoving && (
        <BatchMoveGroupModal
          groups={groups}
          selectedCount={selectedKeys.size}
          onClose={() => setBatchMoving(false)}
          onSelectGroup={handleBatchMoveGroup}
        />
      )}

      <LocalBookUploadModal
        open={uploadModalOpen}
        initialFiles={pendingDropFiles}
        onClose={() => {
          setUploadModalOpen(false)
          setPendingDropFiles(undefined)
        }}
        onImported={load}
      />
    </div>
  )
}

type M3TagTone = 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error' | 'neutral' | 'comic' | 'audio'
