import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { useTranslation } from 'react-i18next'
import { api, ApiRequestError, BookDetails, BookshelfItem, buildOfflineFallbackBook, Chapter, ReadingProgress, setCsrfToken, SourceSummary } from '../api'
import { AppHeader } from '../AppHeader'
import {
  deviceTaskTabFromLocation,
  pageFromPath,
  pathForPage,
  pathForSettingsTab,
  settingsTabFromLocation,
  type AppPage,
  type DeviceTaskTab,
  type SettingsTab,
} from '../appRoutes'
import { ConfigImportModal } from '../ConfigImportModal'
import { ErrorBoundary } from '../ErrorBoundary'
import { kindleRealtimeStore } from '../kindleRealtimeStore'
import { parseBookVariables } from '../lib/bookVariables'
import { Login } from '../Login'
import { isComicArchiveExt, isLocalBook, isPdfExt } from '../localBook'
import type { OpenBook } from '../openBook'
import { getShelfSnapshot } from '../offlineCache'
import { flushOfflineProgress, flushOfflineProgressForBook, getPendingLocalProgressForBook } from '../offlineStorage'
import { PwaManager } from '../PwaManager'
import { clearExactLegacyReaderSession, clearReaderSessionIfMatches, loadMediaReaderState, loadReaderSettings, READER_SESSION_STORAGE_KEY, ReaderSettings, saveReaderSettings } from '../readerSettings'
import { cleanAuthor, cleanTitle } from '../searchFilters'
import { useSearchStore } from '../searchStore'
import { applyThemeClasses } from '../theme'
import { initAppHistory, pushHistoryUrl, replaceHistoryUrl } from '../appHistory'
import { cancelAllConfirmDialogs, ConfirmDialogHost, isConfirmDialogOpen } from '../ConfirmDialog'
import { toast, ToastContainer } from '../Toast'

import { VerificationPanel } from '../VerificationPanel'
import '../i18n'

const LibraryPage = lazy(() => import('../features/library/LibraryPage'))
const ExplorePage = lazy(() => import('../features/explore/ExplorePage'))
const RssPage = lazy(() => import('../features/rss/RssPage'))
const ShelfPage = lazy(() => import('../features/shelf/ShelfPage'))
const SettingsPage = lazy(() => import('../features/settings/SettingsPage'))
const ReaderPage = lazy(() => import('../features/reader/ReaderPage'))

type Page = AppPage
const readerStorageKey = 'legado-open-book-v1'

function isNovelTextBook(book: { bookKind?: string; localFileExt?: string; details?: { bookKind?: string } }): boolean {
  const kind = book.bookKind || book.details?.bookKind
  if (kind === 'comic' || kind === 'audio') return false
  if (isPdfExt(book.localFileExt) || isComicArchiveExt(book.localFileExt)) return false
  return true
}

const PAGE_TITLES: Record<Page, string> = {
  library: '找书 · 阅读',
  explore: '发现 · 阅读',
  rss: '订阅 · 阅读',
  shelf: '书架 · 阅读',
  settings: '设置 · 阅读',
  reader: '阅读正文 · 阅读',
}

function resumeUrlIsRealChapter(url: string, tocUrl?: string): boolean {
  const trimmed = url.trim()
  return trimmed.length > 0 && trimmed !== (tocUrl || '').trim()
}

function countShelfTasks(items: BookshelfItem[], refreshRunning: boolean): number {
  let count = refreshRunning ? 1 : 0
  for (const item of items) {
    if (
      item.cacheState === 'pending' ||
      item.cacheState === 'caching' ||
      item.cacheState === 'failed' ||
      item.cacheState === 'paused' ||
      item.updateError
    ) {
      count += 1
    }
  }
  return count
}

export default function App() {
  const { t } = useTranslation()
  const [ready, setReady] = useState(false)
  const [authenticated, setAuthenticated] = useState(false)
  const [settings, setSettings] = useState<ReaderSettings>(loadReaderSettings)
  const [page, setPage] = useState<Page>(() => pageFromPath(location.pathname, location.hash))
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(() =>
    settingsTabFromLocation(location.pathname, location.search, location.hash),
  )
  const [deviceTaskTab, setDeviceTaskTab] = useState<DeviceTaskTab>(() =>
    deviceTaskTabFromLocation(location.search),
  )
  const [selectedRssSourceId, setSelectedRssSourceId] = useState<string | null>(null)
  const [readerReturnPage, setReaderReturnPage] = useState<Page>('shelf')
  const [configImportOpen, setConfigImportOpen] = useState(false)
  const [dataRefreshVersion, setDataRefreshVersion] = useState(0)
  const [shelfTaskCount, setShelfTaskCount] = useState(0)
  const [settingsTaskCount, setSettingsTaskCount] = useState(0)
  const shelfItemsRef = useRef<BookshelfItem[]>([])
  const shelfRefreshRunningRef = useRef(false)
  const [sources, setSources] = useState<SourceSummary[]>([])
  const [selected, setSelected] = useState<SourceSummary | null>(null)
  const [initialReader] = useState(() => {
    try {
      const restored = loadMediaReaderState<{ book: OpenBook; index: number; positionSynced?: boolean }>(sessionStorage, readerStorageKey)
      if (
        restored &&
        isLocalBook({ sourceId: restored.book.details.sourceId, bookUrl: restored.book.bookUrl }) &&
        !restored.book.localParsedVersion
      ) {
        sessionStorage.removeItem(readerStorageKey)
        return null
      }
      return restored
    } catch {
      return null
    }
  })
  const legacySession = initialReader && !initialReader.positionSynced && isNovelTextBook(initialReader.book)
    ? initialReader
    : null
  const [reader, setReader] = useState<{ book: OpenBook; index: number } | null>(() =>
    legacySession ? null : initialReader,
  )
  const [legacySessionReady, setLegacySessionReady] = useState(legacySession === null)
  const search = useSearchStore()
  const authCheckSeqRef = useRef(0)
  const legacySessionRestoreSeqRef = useRef(0)

  const cancelLegacySessionRestore = useCallback(() => {
    legacySessionRestoreSeqRef.current += 1
    setLegacySessionReady(true)
  }, [])

  useEffect(() => {
    if (!legacySession) return
    const seq = ++legacySessionRestoreSeqRef.current
    const book = legacySession.book as OpenBook
    const { sourceId } = book.details
    const { bookUrl } = book
    const normSha = book.localFileSha256?.trim().toLowerCase() || ''
    const normParsed = book.localParsedVersion?.trim() || ''

    const discardLegacySession = () => {
      if (seq !== legacySessionRestoreSeqRef.current) return
      clearExactLegacyReaderSession(sessionStorage, READER_SESSION_STORAGE_KEY, legacySession)
      setLegacySessionReady(true)
    }

    const discardExactLegacyStorageOnly = () => {
      clearExactLegacyReaderSession(sessionStorage, READER_SESSION_STORAGE_KEY, legacySession)
    }

    void (async () => {
      let flushed: ReadingProgress | undefined
      let currentVersionConflict: ApiRequestError | null = null
      try {
        await flushOfflineProgressForBook(sourceId, bookUrl, async entry => {
          try {
            const res = await api.submitOfflineProgress(entry)
            if (res) {
              const entrySha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
              const entryParsed = entry.expectedLocalParsedVersion?.trim() || ''
              if (entrySha === normSha && entryParsed === normParsed) flushed = res
            }
            return res
          } catch (err) {
            const entrySha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
            const entryParsed = entry.expectedLocalParsedVersion?.trim() || ''
            if (err instanceof ApiRequestError && err.status === 409 && entrySha === normSha && entryParsed === normParsed) {
              currentVersionConflict = err
            }
            throw err
          }
        })
      } catch {
        // Continue with local pending / server progress lookup.
      }
      if (currentVersionConflict) {
        discardExactLegacyStorageOnly()
        if (seq === legacySessionRestoreSeqRef.current) discardLegacySession()
        return
      }
      if (seq !== legacySessionRestoreSeqRef.current) return
      const pending = getPendingLocalProgressForBook(sourceId, bookUrl, book.localFileSha256, book.localParsedVersion)
      const target: ReadingProgress | undefined = pending
        ? {
            sourceId,
            bookUrl,
            chapterUrl: pending.chapterUrl,
            chapterIndex: pending.chapterIndex,
            scrollPosition: pending.scrollPosition,
            positionMs: pending.positionMs ?? undefined,
            updatedAt: pending.updatedAt,
          }
        : (await api.progress(sourceId, bookUrl).catch(() => undefined) ?? flushed)
      if (seq !== legacySessionRestoreSeqRef.current) return
      if (!target || !Number.isInteger(target.chapterIndex) || target.chapterIndex < 0 || !target.chapterUrl) {
        discardLegacySession()
        return
      }
      const chapters = Array.isArray(book.chapters) ? book.chapters : []
      const matched = chapters.find(c => c.url === target.chapterUrl) ?? chapters.find(c => c.index === target.chapterIndex)
      if (!matched) {
        discardLegacySession()
        return
      }
      const confirmedProgress: ReadingProgress = {
        ...target,
        chapterUrl: matched.url,
        chapterIndex: matched.index,
        scrollPosition: Math.min(1, Math.max(0, target.scrollPosition ?? 0)),
      }
      const nextValue = { book: { ...book, progress: confirmedProgress }, index: matched.index, positionSynced: true }
      try {
        sessionStorage.setItem(readerStorageKey, JSON.stringify(nextValue))
      } catch {
        // ignore storage errors
      }
      setReader({ book: nextValue.book, index: nextValue.index })
      setLegacySessionReady(true)
    })()

    return () => {
      if (legacySessionRestoreSeqRef.current === seq) legacySessionRestoreSeqRef.current += 1
    }
  }, [legacySession])

  const syncShelfTaskCount = useCallback(() => {
    setShelfTaskCount(countShelfTasks(shelfItemsRef.current, shelfRefreshRunningRef.current))
  }, [])

  const handleShelfItemsChange = useCallback((nextItems: BookshelfItem[]) => {
    shelfItemsRef.current = nextItems
    syncShelfTaskCount()
  }, [syncShelfTaskCount])

  const handleShelfRefreshRunningChange = useCallback((running: boolean) => {
    shelfRefreshRunningRef.current = running
    syncShelfTaskCount()
  }, [syncShelfTaskCount])

  const handleShelfTaskCountChange = useCallback((count: number) => {
    setShelfTaskCount(count + (shelfRefreshRunningRef.current ? 1 : 0))
  }, [])

  const clearSessionState = useCallback(() => {
    cancelLegacySessionRestore()
    cancelAllConfirmDialogs(false)
    authCheckSeqRef.current += 1
    shelfItemsRef.current = []
    shelfRefreshRunningRef.current = false
    setShelfTaskCount(0)
    setSettingsTaskCount(0)
    setCsrfToken(null)
    setAuthenticated(false)
  }, [cancelLegacySessionRestore])

  useEffect(() => {
    saveReaderSettings(settings)
    applyThemeClasses(settings.theme)
  }, [settings])

  useEffect(() => {
    const handleOnline = () => {
      // 使用不吞网络异常的 submitOfflineProgress，确保网络仍不可达时不误删待提交队列项
      void flushOfflineProgress(item => api.submitOfflineProgress(item))
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [])

  useEffect(() => {
    const seq = ++authCheckSeqRef.current
    void api.session()
      .then(async result => {
        if (seq !== authCheckSeqRef.current) return
        setAuthenticated(result.authenticated)
        setCsrfToken(result.csrfToken ?? null)
        if (result.authenticated) {
          void api.sources().then(setSources).catch(() => undefined)
          // 认证与 CSRF 初始化完成后主动恢复离线队列及孤立的页面退出记录
          void flushOfflineProgress(item => api.submitOfflineProgress(item))
        }
      })
      .catch(() => {
        if (seq !== authCheckSeqRef.current) return
        if (getShelfSnapshot() !== null) setAuthenticated(true)
      })
      .finally(() => {
        if (seq === authCheckSeqRef.current) setReady(true)
      })
  }, [])

  useEffect(() => {
    return kindleRealtimeStore.onAuthError(event => {
      const seq = ++authCheckSeqRef.current
      void api.session()
        .then(result => {
          if (seq !== authCheckSeqRef.current) return
          if (result.authenticated && result.csrfToken) {
            setAuthenticated(true)
            setCsrfToken(result.csrfToken)
            if (event.source === 'http' && event.kind === 'forbidden') {
              // HTTP snapshot returned 403 while session is valid: restore auth state and arm
              // delayed periodic fallback recovery without triggering an immediate retry loop.
              kindleRealtimeStore.recoverAuthenticatedSession('deferred_fallback', event.message)
              return
            }
            kindleRealtimeStore.recoverAuthenticatedSession(
              event.kind === 'forbidden' ? 'fallback_only' : 'realtime',
            )
          } else {
            clearSessionState()
          }
        })
        .catch(() => {
          if (seq !== authCheckSeqRef.current) return
          clearSessionState()
        })
    })
  }, [clearSessionState])

  useEffect(() => {
    initAppHistory()
    const initial = pageFromPath(location.pathname, location.hash)
    if (initial === 'settings') {
      const nextTab = settingsTabFromLocation(location.pathname, location.search, location.hash)
      const nextDeviceTab = deviceTaskTabFromLocation(location.search)
      setSettingsTab(nextTab)
      setDeviceTaskTab(nextDeviceTab)
      const targetUrl = pathForSettingsTab(nextTab, nextTab === 'devices' ? nextDeviceTab : undefined)
      replaceHistoryUrl(targetUrl)
    } else {
      const initialPath = pathForPage(initial)
      replaceHistoryUrl(`${initialPath}${location.search}`)
    }

    const sync = () => {
      cancelLegacySessionRestore()
      if (isConfirmDialogOpen()) {
        cancelAllConfirmDialogs(true)
      }
      const routed = pageFromPath(location.pathname, location.hash)
      setPage(routed)
      if (routed === 'settings') {
        const nextTab = settingsTabFromLocation(location.pathname, location.search, location.hash)
        const nextDeviceTab = deviceTaskTabFromLocation(location.search)
        setSettingsTab(nextTab)
        setDeviceTaskTab(nextDeviceTab)
        const targetUrl = pathForSettingsTab(nextTab, nextTab === 'devices' ? nextDeviceTab : undefined)
        if (location.hash || location.pathname !== pathForPage('settings')) {
          replaceHistoryUrl(targetUrl)
        }
      } else if (location.hash) {
        replaceHistoryUrl(`${pathForPage(routed)}${location.search}`)
      }
    }
    addEventListener('popstate', sync)
    addEventListener('hashchange', sync)
    return () => {
      removeEventListener('popstate', sync)
      removeEventListener('hashchange', sync)
    }
  }, [cancelLegacySessionRestore])

  useEffect(() => {
    document.title = PAGE_TITLES[page]
  }, [page])

  useEffect(() => {
    if (page !== 'reader' || reader || !legacySessionReady) return
    const path = pathForPage('shelf')
    replaceHistoryUrl(path)
    setPage('shelf')
  }, [page, reader, legacySessionReady])

  const navigate = (next: Page) => {
    if (next === 'reader' && !reader) return
    cancelLegacySessionRestore()
    cancelAllConfirmDialogs(false)
    const target = next === 'settings'
      ? pathForSettingsTab(settingsTab, settingsTab === 'devices' ? deviceTaskTab : undefined)
      : pathForPage(next)
    if (`${location.pathname}${location.search}` !== target) pushHistoryUrl(target)
    setPage(next)
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  const navigateSettings = (tab: SettingsTab, rssSourceId?: string, section?: DeviceTaskTab) => {
    cancelAllConfirmDialogs(false)
    setSettingsTab(tab)
    if (rssSourceId !== undefined) setSelectedRssSourceId(rssSourceId)
    const nextSection = tab === 'devices' ? (section ?? 'devices') : undefined
    if (tab === 'devices') setDeviceTaskTab(nextSection ?? 'devices')
    const target = pathForSettingsTab(tab, nextSection)
    if (`${location.pathname}${location.search}` !== target) pushHistoryUrl(target)
    setPage('settings')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  const changeSettingsTab = (tab: SettingsTab) => {
    cancelAllConfirmDialogs(false)
    setSettingsTab(tab)
    const target = pathForSettingsTab(tab, tab === 'devices' ? deviceTaskTab : undefined)
    if (`${location.pathname}${location.search}` !== target) replaceHistoryUrl(target)
  }

  const changeDeviceTaskTab = (section: DeviceTaskTab) => {
    cancelAllConfirmDialogs(false)
    setDeviceTaskTab(section)
    const target = pathForSettingsTab('devices', section)
    if (`${location.pathname}${location.search}` !== target) replaceHistoryUrl(target)
  }

  const rememberReader = (book: OpenBook, index: number) => {
    const value = { book, index, positionSynced: isNovelTextBook(book) }
    setReader(value)
    try {
      sessionStorage.setItem(readerStorageKey, JSON.stringify(value))
    } catch {
      // ignore storage errors in private mode
    }
  }

  const updateCurrentReader = (book: OpenBook, index: number) => {
    setReader(current => {
      if (!current) return current
      if (
        current.book.bookUrl !== book.bookUrl ||
        current.book.details.sourceId !== book.details.sourceId ||
        current.book.localFileSha256 !== book.localFileSha256 ||
        current.book.localParsedVersion !== book.localParsedVersion
      ) {
        return current
      }
      const value = { book, index, positionSynced: isNovelTextBook(book) }
      try {
        sessionStorage.setItem(readerStorageKey, JSON.stringify(value))
      } catch {
        // ignore storage errors in private mode
      }
      return value
    })
  }

  const openReader = (book: OpenBook, index: number, origin: Page = 'library') => {
    cancelLegacySessionRestore()
    cancelAllConfirmDialogs(false)
    rememberReader(book, index)
    setReaderReturnPage(origin)
    const path = pathForPage('reader')
    if (location.pathname !== path) pushHistoryUrl(path)
    setPage('reader')
  }

  const openShelfItem = async (item: BookshelfItem) => {
    cancelLegacySessionRestore()
    const fallbackCover = item.coverKey
      ? api.cover(item.coverKey)
      : (item.alternateSources?.find(s => s.coverUrl?.trim())?.coverUrl?.trim() || item.coverUrl || undefined)
    const safeDetails: BookDetails = {
      sourceId: item.sourceId,
      name: cleanTitle(item.name) || item.name,
      author: cleanAuthor(item.author) || item.author,
      coverUrl: fallbackCover,
      intro: undefined,
      tocUrl: item.tocUrl,
      variables: parseBookVariables(item.variable),
      bookKind: item.bookKind,
      alternateSources: item.alternateSources,
    }
    const offlineContext = {
      name: safeDetails.name,
      author: safeDetails.author,
      tocUrl: safeDetails.tocUrl,
      bookKind: safeDetails.bookKind,
      variables: safeDetails.variables,
      expectedLocalFileSha256: item.localFileSha256,
      expectedLocalParsedVersion: item.localParsedVersion,
    }

    const openOfflineFallback = async (
      fallbackPending: Awaited<ReturnType<typeof getPendingLocalProgressForBook>>,
      fetchedProgress: ReadingProgress | undefined,
      notifyNoCachedBody: boolean,
    ) => {
      const resumeIdx = fallbackPending?.chapterIndex ?? fetchedProgress?.chapterIndex ?? item.chapterIndex
      const resumeChapterUrl = fallbackPending?.chapterUrl || fetchedProgress?.chapterUrl || undefined
      const resumeScroll = fallbackPending?.scrollPosition ?? fetchedProgress?.scrollPosition ?? item.scrollPosition ?? 0
      const resumePositionMs = fallbackPending?.positionMs ?? fetchedProgress?.positionMs
      const resumeUpdatedAt = fallbackPending?.updatedAt ?? fetchedProgress?.updatedAt ?? item.lastReadAt
      const rebuilt = await buildOfflineFallbackBook({
        sourceId: safeDetails.sourceId,
        bookUrl: item.bookUrl,
        resumeIndex: resumeIdx,
        resumeChapterUrl,
        scrollPosition: resumeScroll,
        positionMs: resumePositionMs ?? undefined,
        updatedAt: resumeUpdatedAt,
        context: offlineContext,
      }).catch(() => null)
      if (rebuilt) {
        openReader({
          details: safeDetails,
          bookUrl: item.bookUrl,
          chapters: rebuilt.chapters,
          progress: rebuilt.progress,
          holdProgressOnOpen: !rebuilt.isExactResume,
          bookKind: item.bookKind,
          localFileExt: item.localFileExt,
          localFileSha256: item.localFileSha256,
          localParsedVersion: item.localParsedVersion,
          localDeliveryMode: item.localDeliveryMode,
          localPageCount: item.localPageCount,
        }, rebuilt.index, 'shelf')
        toast.warning('离线目录已不可用，正在使用本机已缓存的章节阅读')
        return
      }
      const pendingUrl = fallbackPending?.chapterUrl?.trim() || ''
      const fallbackUrl = resumeUrlIsRealChapter(pendingUrl, item.tocUrl) ? pendingUrl : ''
      const fallbackIndex = fallbackPending?.chapterIndex
      if (!fallbackPending || !fallbackUrl || fallbackIndex === undefined || !Number.isInteger(fallbackIndex) || fallbackIndex < 0) {
        toast.warning('暂无可用目录或离线正文，请联网后重试')
        return
      }
      openReader({
        details: safeDetails,
        bookUrl: item.bookUrl,
        chapters: [{
          index: fallbackIndex,
          title: fallbackPending.chapterTitle || t('shelf.chapterAt', '第 {{count}} 章', { count: fallbackIndex + 1 }),
          url: fallbackUrl,
        }],
        progress: {
          sourceId: item.sourceId,
          bookUrl: item.bookUrl,
          chapterUrl: fallbackUrl,
          chapterIndex: fallbackIndex,
          scrollPosition: resumeScroll,
          positionMs: resumePositionMs ?? undefined,
          updatedAt: resumeUpdatedAt,
        },
        bookKind: item.bookKind,
        localFileExt: item.localFileExt,
        localFileSha256: item.localFileSha256,
        localParsedVersion: item.localParsedVersion,
        localDeliveryMode: item.localDeliveryMode,
        localPageCount: item.localPageCount,
      }, fallbackIndex, 'shelf')
      toast.warning(
        notifyNoCachedBody
          ? '本机暂无该位置的离线正文缓存，请联网后重试'
          : t('reader.slowSourceOfflineFallback', '书源网络较慢，已为您进入离线阅读模式'),
      )
    }

    const normSha = item.localFileSha256?.trim().toLowerCase() || ''
    const normParsed = item.localParsedVersion?.trim() || ''
    let currentVersionConflict: ApiRequestError | null = null
    let fetchedProgress: ReadingProgress | undefined
    let flushedProgress: ReadingProgress | undefined
    const bestRemoteProgress = (remote?: ReadingProgress): ReadingProgress | undefined =>
      flushedProgress && (!remote || (flushedProgress.updatedAt ?? 0) >= (remote.updatedAt ?? 0)) ? flushedProgress : remote
    try {
      // 打开书籍前先等待本书在飞登记并尝试补发待同步/退出记录；
      // 若补发因临时网络故障（如 503）未能提交，仍保留本地同版本未提交进度并优先用其恢复阅读，防止旧服务端进度覆盖它。
      await flushOfflineProgressForBook(
        safeDetails.sourceId,
        item.bookUrl,
        async entry => {
          try {
            const res = await api.submitOfflineProgress(entry)
            if (res) {
              const entrySha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
              const entryParsed = entry.expectedLocalParsedVersion?.trim() || ''
              if (entrySha === normSha && entryParsed === normParsed) flushedProgress = res
            }
            return res
          } catch (err) {
            const entrySha = entry.expectedLocalFileSha256?.trim().toLowerCase() || ''
            const entryParsed = entry.expectedLocalParsedVersion?.trim() || ''
            if (err instanceof ApiRequestError && err.status === 409 && entrySha === normSha && entryParsed === normParsed) {
              currentVersionConflict = err
            }
            throw err
          }
        },
      ).catch(() => 0)
      if (currentVersionConflict) throw currentVersionConflict
      const pendingLocal = getPendingLocalProgressForBook(
        safeDetails.sourceId,
        item.bookUrl,
        item.localFileSha256,
        item.localParsedVersion,
      )
      const [chaptersResult, progress] = await Promise.all([
        api.chapters(safeDetails.sourceId, item.bookUrl, safeDetails.tocUrl, offlineContext).then(
          chapters => ({ chapters, failed: false }),
          (chapterErr: unknown) => ({ chapters: [] as Chapter[], failed: true, error: chapterErr }),
        ),
        pendingLocal ? Promise.resolve(undefined) : api.progress(safeDetails.sourceId, item.bookUrl).catch(() => undefined),
      ])
      fetchedProgress = progress
      if (currentVersionConflict) throw currentVersionConflict
      if (chaptersResult.failed) {
        const chapterErr = (chaptersResult as { error?: unknown }).error
        if (chapterErr instanceof ApiRequestError && chapterErr.status === 409) throw chapterErr
        const fallbackPending = getPendingLocalProgressForBook(
          safeDetails.sourceId,
          item.bookUrl,
          item.localFileSha256,
          item.localParsedVersion,
        )
        await openOfflineFallback(fallbackPending, bestRemoteProgress(progress), false)
        return
      }
      const chapters = chaptersResult.chapters
      if (chapters.length === 0) {
        const fallbackPending = getPendingLocalProgressForBook(
          safeDetails.sourceId,
          item.bookUrl,
          item.localFileSha256,
          item.localParsedVersion,
        )
        await openOfflineFallback(fallbackPending, bestRemoteProgress(progress), false)
        return
      }

      let mergedProgress: ReadingProgress | undefined = pendingLocal
        ? {
            sourceId: pendingLocal.sourceId,
            bookUrl: pendingLocal.bookUrl,
            chapterUrl: pendingLocal.chapterUrl,
            chapterIndex: pendingLocal.chapterIndex,
            scrollPosition: pendingLocal.scrollPosition,
            positionMs: pendingLocal.positionMs,
            bookKind: pendingLocal.bookKind,
            updatedAt: pendingLocal.updatedAt,
          }
        : bestRemoteProgress(progress)
      if (!pendingLocal) {
        try {
          const merged = await api.mergeProgress({
            sourceId: safeDetails.sourceId,
            bookUrl: item.bookUrl,
            chapters,
            bookKind: item.bookKind,
            expectedLocalFileSha256: item.localFileSha256,
            expectedLocalParsedVersion: item.localParsedVersion,
          })
          if (merged?.progress) mergedProgress = merged.progress
        } catch (mergeErr) {
          if (mergeErr instanceof ApiRequestError && mergeErr.status === 409) {
            throw mergeErr
          }
          // ignore transient merge errors
        }
      }

      const resumeIdx = mergedProgress?.chapterIndex ?? item.chapterIndex ?? 0
      openReader({
        details: safeDetails,
        bookUrl: item.bookUrl,
        chapters,
        bookKind: item.bookKind,
        localFileExt: item.localFileExt,
        localFileSha256: item.localFileSha256,
        localParsedVersion: item.localParsedVersion,
        localDeliveryMode: item.localDeliveryMode,
        localPageCount: item.localPageCount,
        progress: mergedProgress || (item.chapterIndex !== undefined ? {
          sourceId: item.sourceId,
          bookUrl: item.bookUrl,
          chapterUrl: chapters[resumeIdx]?.url || '',
          chapterIndex: resumeIdx,
          scrollPosition: item.scrollPosition ?? 0,
          updatedAt: item.lastReadAt,
        } : undefined),
      }, resumeIdx, 'shelf')
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409) {
        cancelLegacySessionRestore()
        clearReaderSessionIfMatches(sessionStorage, readerStorageKey, {
          sourceId: safeDetails.sourceId,
          bookUrl: item.bookUrl,
          ...(item.localFileSha256 !== undefined ? { localFileSha256: item.localFileSha256 } : {}),
          ...(item.localParsedVersion !== undefined ? { localParsedVersion: item.localParsedVersion } : {}),
        })
        setReader(current => {
          if (!current) return current
          if (current.book.details.sourceId !== safeDetails.sourceId || current.book.bookUrl !== item.bookUrl) return current
          if (item.localFileSha256 !== undefined && (current.book.localFileSha256 || undefined) !== (item.localFileSha256 || undefined)) return current
          if (item.localParsedVersion !== undefined && (current.book.localParsedVersion || undefined) !== (item.localParsedVersion || undefined)) return current
          return null
        })
        toast.warning(err.message || t('reader.localVersionConflict', '本地书籍已更新，正在刷新书架，请重新打开'))
        setDataRefreshVersion(v => v + 1)
        return
      }
      const fallbackPending = getPendingLocalProgressForBook(
        safeDetails.sourceId,
        item.bookUrl,
        item.localFileSha256,
        item.localParsedVersion,
      )
      await openOfflineFallback(fallbackPending, bestRemoteProgress(fetchedProgress), true)
    }
  }

  const logout = async () => {
    authCheckSeqRef.current += 1
    try {
      await api.logout()
    } catch {
      // Clear local session even if the server returns 503 / network error.
    } finally {
      clearSessionState()
    }
  }

  const loadingFallback = (
    <main className="app-loading">
      <div className="m3-row m3-gap-2-5">
        <M3eLoadingIndicator
          variant="uncontained"
          aria-label="Loading"
          className="m3-loading-indicator"
          style={
            {
              '--m3e-loading-indicator-active-indicator-size': '22px',
              '--m3e-loading-indicator-container-size': '22px',
              width: '22px',
              height: '22px',
              flexShrink: 0,
            } as CSSProperties
          }
        />
        <span>{t('common.loading', '正在载入…')}</span>
      </div>
    </main>
  )

  return (
    <>
      <ToastContainer />
      <ConfirmDialogHost />
      <PwaManager />
      {!ready ? (
        loadingFallback
      ) : !authenticated ? (
        <Login
          onLogin={() => {
            authCheckSeqRef.current += 1
            setAuthenticated(true)
            void api.sources().then(setSources).catch(() => undefined)
            void flushOfflineProgress(item => api.submitOfflineProgress(item))
          }}
        />
      ) : page === 'reader' && reader ? (
        <>
          <Suspense fallback={loadingFallback}>
            <ReaderPage
              key={`${reader.book.details.sourceId}:${reader.book.bookUrl}:${reader.book.localFileSha256 ?? ''}:${reader.book.localParsedVersion ?? ''}`}
              book={reader.book}
              startIndex={reader.index}
              onClose={() => navigate(readerReturnPage)}
              onBookChange={updateCurrentReader}
              onThemeChange={nextTheme => setSettings(current => ({ ...current, theme: nextTheme }))}
              source={sources.find(source => source.id === reader.book.details.sourceId)}
              theme={settings.theme}
            />
          </Suspense>
          <VerificationPanel />
        </>
      ) : (
        <>
          <AppHeader
            page={page}
            settings={settings}
            searching={search.loading}
            shelfTaskCount={shelfTaskCount}
            settingsTaskCount={settingsTaskCount}
            onSettingsTaskCountChange={setSettingsTaskCount}
            onSettingsChange={setSettings}
            onNavigate={navigate}
            onOpenConfigImport={() => setConfigImportOpen(true)}
            onLogout={() => void logout()}
          >
            <ErrorBoundary>
              <Suspense fallback={loadingFallback}>
                {page === 'settings' ? (
                  <SettingsPage
                    key={`settings-${dataRefreshVersion}`}
                    tab={settingsTab}
                    onTabChange={changeSettingsTab}
                    deviceTab={deviceTaskTab}
                    onDeviceTabChange={changeDeviceTaskTab}
                    onOpenShelf={() => navigate('shelf')}
                    onShelfTaskCountChange={handleShelfTaskCountChange}
                    selectedSource={selected}
                    onSelectSource={setSelected}
                    onSourcesChange={setSources}
                    selectedRssSourceId={selectedRssSourceId}
                    onSelectRssSourceId={setSelectedRssSourceId}
                    taskCount={settingsTaskCount}
                  />
                ) : page === 'rss' ? (
                  <RssPage
                    key={`rss-${dataRefreshVersion}`}
                    onManageRssSources={sourceId => navigateSettings('rss', sourceId ?? '')}
                  />
                ) : page === 'explore' ? (
                  <ExplorePage
                    key={`explore-${dataRefreshVersion}`}
                    sources={sources}
                    onRead={book => openReader(book, book.progress?.chapterIndex ?? 0, 'explore')}
                    onOpenShelf={() => navigate('shelf')}
                    onEditSource={source => {
                      setSelected(source)
                      navigateSettings('sources')
                    }}
                    onSearchSource={source => {
                      search.setSearchScope([], [source.id])
                      navigate('library')
                    }}
                    onSourcesChange={() => {
                      void api.sources().then(setSources).catch(() => undefined)
                    }}
                  />
                ) : page === 'shelf' ? (
                  <ShelfPage
                    key={`shelf-${dataRefreshVersion}`}
                    sources={sources}
                    onOpenBook={item => void openShelfItem(item)}
                    onOpenTasks={section => navigateSettings('devices', undefined, section)}
                    onShelfItemsChange={handleShelfItemsChange}
                    onRefreshRunningChange={handleShelfRefreshRunningChange}
                  />
                ) : (
                  <LibraryPage
                    sources={sources}
                    onRead={book => openReader(book, book.progress?.chapterIndex ?? 0)}
                    onOpenShelf={() => navigate('shelf')}
                  />
                )}
              </Suspense>
            </ErrorBoundary>
          </AppHeader>
          {configImportOpen && (
            <ConfigImportModal
              onClose={() => setConfigImportOpen(false)}
              onImported={() => {
                setDataRefreshVersion(version => version + 1)
                void api.sources().then(setSources).catch(() => undefined)
              }}
            />
          )}
          <VerificationPanel />
        </>
      )}
    </>
  )
}
