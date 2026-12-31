import React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import {
  api,
  ExploreKindItem,
  SearchResult,
  SourceSummary,
  UNGROUPED_SOURCE_GROUP,
} from '../../api'
import { M3eDropdown, type M3eDropdownElement } from '../../Dropdown'
import { BookCover } from '../../BookCover'
import { pushHistoryUrl, replaceHistoryUrl } from '../../appHistory'
import { confirmDialog } from '../../ConfirmDialog'
import { decodeDropdownValue, encodeDropdownValue } from '../../dropdownValue'
import { Icon } from '../../icons'
import type { OpenBook } from '../../openBook'
import { cleanAuthor, cleanTitle } from '../../searchFilters'
import { ShelfKindTag } from '../../ShelfKindTag'
import { SourceLoginModal } from '../../SourceLoginModal'
import { isInlineBrowserTarget } from '../../sourceSettingsResult'
import { SourceWebViewModal } from '../../SourceWebViewModal'
import { toast } from '../../Toast'
import {
  getFlexRowItemStyle,
  mapFlexJustifyContent,
  mapFlexTextAlign,
} from '../../ui/flexRowUi'

import { ExploreBookDetailModal } from './ExploreBookDetailModal'

const isHttpUrl = (val?: string | null) => Boolean(val && /^https?:\/\//i.test(val.trim()))

function sourceTypeLabel(type?: number): string | null {
  if (type === 1) return '听书'
  if (type === 2) return '漫画'
  if (type === 3) return '文件'
  if (type === 4) return '视频'
  return null
}

function readUrlSelection(): { sourceId: string | null; catId: string | null } {
  const params = new URLSearchParams(window.location.search)
  return {
    sourceId: params.get('source'),
    catId: params.get('cat'),
  }
}

function syncUrlSelection(sourceId: string | null, catId: string | null, replace = false) {
  const params = new URLSearchParams()
  if (sourceId) params.set('source', sourceId)
  if (sourceId && catId) params.set('cat', catId)
  const nextUrl = `/explore/${params.toString() ? `?${params.toString()}` : ''}`
  const current = `${window.location.pathname}${window.location.search}`
  if (current === nextUrl) return
  if (replace) replaceHistoryUrl(nextUrl)
  else pushHistoryUrl(nextUrl)
}

function shelfKey(name: string, author?: string): string {
  const cleanN = cleanTitle(name).toLowerCase()
  const cleanA = (cleanAuthor(author) || '').toLowerCase()
  return cleanA ? `${cleanN}\u0000${cleanA}` : cleanN
}

function exactShelfKey(sourceId: string, bookUrl: string): string {
  return `${sourceId}\u0000${bookUrl}`
}

function splitSourceGroups(group?: string): string[] {
  if (!group) return []
  return group
    .split(/[,，;；]/)
    .map(token => token.trim())
    .filter(Boolean)
}

export default function ExplorePage({
  sources: allSources,
  onRead,
  onOpenShelf,
  onEditSource,
  onSearchSource,
  onSourcesChange,
}: {
  sources: SourceSummary[]
  onRead: (book: OpenBook) => void
  onOpenShelf: () => void
  onEditSource: (source: SourceSummary) => void
  onSearchSource: (source: SourceSummary) => void
  onSourcesChange: () => void
}) {
  const [exploreSources, setExploreSources] = useState<SourceSummary[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [listCollapsed, setListCollapsed] = useState(false)

  const initialSelection = useMemo(() => readUrlSelection(), [])
  const [activeSourceId, setActiveSourceId] = useState<string | null>(initialSelection.sourceId)
  const [activeCatId, setActiveCatId] = useState<string | null>(initialSelection.catId)
  const [categoriesCollapsed, setCategoriesCollapsed] = useState(false)

  const [catLoading, setCatLoading] = useState(false)
  const [catError, setCatError] = useState('')
  const [catCached, setCatCached] = useState(false)
  const [categories, setCategories] = useState<ExploreKindItem[]>([])
  const [infoMap, setInfoMap] = useState<Record<string, string>>({})
  const [actionBusyId, setActionBusyId] = useState<string | null>(null)

  const [books, setBooks] = useState<SearchResult[]>([])
  const [booksPage, setBooksPage] = useState(1)
  const [booksHasMore, setBooksHasMore] = useState(false)
  const [booksLoading, setBooksLoading] = useState(false)
  const [booksError, setBooksError] = useState('')
  const [booksRetryPage, setBooksRetryPage] = useState(1)
  const [activeCategoryTitle, setActiveCategoryTitle] = useState('')

  const [shelfExactKeys, setShelfExactKeys] = useState<Set<string>>(new Set())
  const [shelfTitleKeys, setShelfTitleKeys] = useState<Set<string>>(new Set())
  const [detailBook, setDetailBook] = useState<SearchResult | null>(null)
  const [loginSource, setLoginSource] = useState<SourceSummary | null>(null)
  const [webViewState, setWebViewState] = useState<{ source: SourceSummary; url: string } | null>(null)
  const [pageJumpOpen, setPageJumpOpen] = useState(false)
  const [pageJumpInput, setPageJumpInput] = useState('1')

  const activeSourceIdRef = useRef<string | null>(activeSourceId)
  activeSourceIdRef.current = activeSourceId
  const activeCatIdRef = useRef<string | null>(activeCatId)
  activeCatIdRef.current = activeCatId
  const infoMapRef = useRef<Record<string, string>>({})
  infoMapRef.current = infoMap
  const catReqSeqRef = useRef(0)
  const bookReqSeqRef = useRef(0)
  const actionReqSeqRef = useRef(0)
  const debounceTimersRef = useRef<Map<string, number>>(new Map())
  const pressTimersRef = useRef<Map<string, { firedLong: boolean; timer: number }>>(new Map())
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null)
  const autoLoadLockRef = useRef(false)

  const clearTimers = useCallback(() => {
    debounceTimersRef.current.forEach(id => window.clearTimeout(id))
    debounceTimersRef.current.clear()
    pressTimersRef.current.forEach(entry => window.clearTimeout(entry.timer))
    pressTimersRef.current.clear()
  }, [])

  useEffect(() => () => clearTimers(), [clearTimers])

  const loadExploreSources = useCallback(async () => {
    setSourcesLoading(true)
    try {
      const list = await api.exploreSources()
      setExploreSources(list)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载发现源失败')
    } finally {
      setSourcesLoading(false)
    }
  }, [])

  const loadShelfIndex = useCallback(async () => {
    try {
      const items = await api.bookshelf()
      const exact = new Set<string>()
      const titles = new Set<string>()
      for (const item of items) {
        exact.add(exactShelfKey(item.sourceId, item.bookUrl))
        titles.add(shelfKey(item.name, item.author))
      }
      setShelfExactKeys(exact)
      setShelfTitleKeys(titles)
    } catch {
      // ignore shelf badge fetch failures
    }
  }, [])

  useEffect(() => {
    void loadExploreSources()
    void loadShelfIndex()
  }, [loadExploreSources, loadShelfIndex])

  // 监听浏览器前进/后退同步选中的源与分类
  useEffect(() => {
    const handlePop = () => {
      const { sourceId, catId } = readUrlSelection()
      setActiveSourceId(sourceId)
      setActiveCatId(catId)
    }
    window.addEventListener('popstate', handlePop)
    return () => window.removeEventListener('popstate', handlePop)
  }, [])

  const activeSource = useMemo(
    () => exploreSources.find(s => s.id === activeSourceId)
      ?? allSources.find(s => s.id === activeSourceId)
      ?? null,
    [exploreSources, allSources, activeSourceId],
  )

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of exploreSources) {
      for (const token of splitSourceGroups(s.group)) {
        set.add(token)
      }
    }
    return Array.from(set).sort()
  }, [exploreSources])

  const filteredSources = useMemo(() => {
    const q = query.trim().toLowerCase()
    return exploreSources.filter(source => {
      if (groupFilter) {
        const tokens = splitSourceGroups(source.group)
        if (groupFilter === UNGROUPED_SOURCE_GROUP && tokens.length > 0) return false
        if (groupFilter !== UNGROUPED_SOURCE_GROUP && !tokens.some(token => token.toLowerCase() === groupFilter.toLowerCase())) {
          return false
        }
      }
      if (!q) return true
      return (
        source.name.toLowerCase().includes(q)
        || source.url.toLowerCase().includes(q)
        || (source.group ?? '').toLowerCase().includes(q)
      )
    })
  }, [exploreSources, groupFilter, query])

  const loadCategories = useCallback(async (sourceId: string, forceRefresh = false) => {
    const seq = ++catReqSeqRef.current
    setCatLoading(true)
    setCatError('')
    try {
      const resp = forceRefresh
        ? await api.refreshExploreCategories(sourceId)
        : await api.exploreCategories(sourceId)
      if (seq !== catReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      setCategories(resp.items)
      setInfoMap(resp.infoMap ?? {})
      infoMapRef.current = resp.infoMap ?? {}
      setCatCached(resp.cached)
      if (resp.error) {
        setCatError(resp.error)
      }
    } catch (err) {
      if (seq !== catReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      setCategories([])
      setCatError(err instanceof Error ? err.message : '加载分类失败')
    } finally {
      if (seq === catReqSeqRef.current && activeSourceIdRef.current === sourceId) setCatLoading(false)
    }
  }, [])

  useEffect(() => {
    clearTimers()
    actionReqSeqRef.current++
    setActionBusyId(null)
    if (!activeSourceId) {
      catReqSeqRef.current++
      bookReqSeqRef.current++
      setCategories([])
      setInfoMap({})
      infoMapRef.current = {}
      setCatError('')
      setBooks([])
      setActiveCategoryTitle('')
      return
    }
    setCategoriesCollapsed(false)
    void loadCategories(activeSourceId, false)
  }, [activeSourceId, loadCategories, clearTimers])

  const loadBooks = useCallback(async (sourceId: string, catId: string, page: number, append: boolean) => {
    const seq = ++bookReqSeqRef.current
    autoLoadLockRef.current = true
    setBooksLoading(true)
    setBooksError('')
    try {
      const resp = await api.exploreBooks(sourceId, catId, page)
      if (seq !== bookReqSeqRef.current || activeSourceIdRef.current !== sourceId || activeCatIdRef.current !== catId) return
      setActiveCategoryTitle(resp.title)
      setBooksPage(resp.page)
      if (append) {
        setBooks(prev => {
          const seen = new Set(prev.map(b => b.bookUrl))
          const uniqueAdded = resp.books.filter(b => !seen.has(b.bookUrl))
          setBooksHasMore(resp.hasMore && uniqueAdded.length > 0)
          return uniqueAdded.length > 0 ? [...prev, ...uniqueAdded] : prev
        })
      } else {
        const seen = new Set<string>()
        const deduped = resp.books.filter(b => {
          if (seen.has(b.bookUrl)) return false
          seen.add(b.bookUrl)
          return true
        })
        setBooks(deduped)
        setBooksHasMore(resp.hasMore && deduped.length > 0)
      }
    } catch (err) {
      if (seq !== bookReqSeqRef.current || activeSourceIdRef.current !== sourceId || activeCatIdRef.current !== catId) return
      setBooksRetryPage(page)
      setBooksError(err instanceof Error ? err.message : '获取发现书籍失败')
      if (!append) setBooks([])
    } finally {
      if (seq === bookReqSeqRef.current && activeSourceIdRef.current === sourceId && activeCatIdRef.current === catId) {
        autoLoadLockRef.current = false
        setBooksLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!activeSourceId || !activeCatId) {
      autoLoadLockRef.current = false
      setBooks([])
      setBooksError('')
      setBooksHasMore(false)
      setActiveCategoryTitle('')
      return
    }
    const matched = categories.find(item => item.id === activeCatId)
    if (matched) setActiveCategoryTitle(matched.displayTitle || matched.title)
    void loadBooks(activeSourceId, activeCatId, 1, false)
  }, [activeSourceId, activeCatId, loadBooks]) // eslint-disable-line react-hooks/exhaustive-deps

  // 滑到底部时自动加载下一页
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current
    if (
      typeof IntersectionObserver === 'undefined'
      || !sentinel
      || !activeSourceId
      || !activeCatId
      || !booksHasMore
      || booksLoading
      || Boolean(booksError)
      || books.length === 0
    ) {
      return
    }
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting) || autoLoadLockRef.current) return
        if (activeSourceIdRef.current !== activeSourceId || activeCatIdRef.current !== activeCatId) return
        autoLoadLockRef.current = true
        void loadBooks(activeSourceId, activeCatId, booksPage + 1, true)
      },
      { root: null, rootMargin: '200px 0px', threshold: 0 },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [activeSourceId, activeCatId, booksHasMore, booksLoading, booksError, books.length, booksPage, loadBooks])

  const handleSelectSource = (source: SourceSummary) => {
    setActiveSourceId(source.id)
    setActiveCatId(null)
    setCategoriesCollapsed(false)
    syncUrlSelection(source.id, null)
  }

  const handleSelectCategory = (item: ExploreKindItem) => {
    if (!activeSourceId || !item.hasUrl) return
    setActiveCatId(item.id)
    setActiveCategoryTitle(item.displayTitle || item.title)
    syncUrlSelection(activeSourceId, item.id)
  }

  const handleMobileBack = () => {
    if (activeCatId && activeSourceId) {
      setActiveCatId(null)
      syncUrlSelection(activeSourceId, null)
    } else if (activeSourceId) {
      setActiveSourceId(null)
      setActiveCatId(null)
      syncUrlSelection(null, null)
    }
  }

  const handleControlAction = useCallback(async (
    item: ExploreKindItem,
    nextVal?: string,
    isLongClick = false,
    textInputsPatch?: Record<string, string>,
  ) => {
    const targetSourceId = activeSourceIdRef.current
    const targetSource = activeSource
    if (!targetSourceId) return
    const seq = ++actionReqSeqRef.current
    setActionBusyId(item.id)
    try {
      // 仅提交当前控件的增量 value（按钮动作附带文本输入框最新值），由服务端串行合并进权威 infoMap
      const resp = await api.executeExploreAction(targetSourceId, {
        controlId: item.id,
        value: nextVal,
        infoMap: textInputsPatch,
        isLongClick,
      })
      if (activeSourceIdRef.current !== targetSourceId || seq !== actionReqSeqRef.current) return
      if (resp.infoMap) {
        setInfoMap(resp.infoMap)
        infoMapRef.current = resp.infoMap
      }
      if (resp.error) {
        toast.error(resp.error)
      } else if (resp.toastMessages.length > 0) {
        resp.toastMessages.forEach(msg => toast.info(msg))
      }
      if (resp.copyText) {
        await navigator.clipboard.writeText(resp.copyText).catch(() => undefined)
        if (activeSourceIdRef.current !== targetSourceId || seq !== actionReqSeqRef.current) return
        toast.info(`已复制：${resp.copyText}`)
      }
      if (resp.openUrl) {
        if ((isInlineBrowserTarget(resp.openUrl) || isHttpUrl(resp.openUrl)) && targetSource) {
          setWebViewState({ source: targetSource, url: resp.openUrl })
        } else {
          window.open(resp.openUrl, '_blank', 'noopener,noreferrer')
        }
      }
      if (resp.refreshExplore && activeSourceIdRef.current === targetSourceId && seq === actionReqSeqRef.current) {
        await loadCategories(targetSourceId, true)
      }
    } catch (err) {
      if (activeSourceIdRef.current !== targetSourceId || seq !== actionReqSeqRef.current) return
      toast.error(err instanceof Error ? err.message : '操作执行失败')
    } finally {
      if (seq === actionReqSeqRef.current && activeSourceIdRef.current === targetSourceId) {
        setActionBusyId(null)
      }
    }
  }, [activeSource, loadCategories])

  const bindPressHandlers = (id: string, onTrigger: (isLong: boolean) => void) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || actionBusyId !== null) return
      const existing = pressTimersRef.current.get(id)
      if (existing) window.clearTimeout(existing.timer)
      const entry = {
        firedLong: false,
        timer: window.setTimeout(() => {
          entry.firedLong = true
          pressTimersRef.current.delete(id)
          onTrigger(true)
        }, 666),
      }
      pressTimersRef.current.set(id, entry)
    },
    onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
      if (!entry.firedLong && actionBusyId === null) onTrigger(false)
    },
    onPointerLeave: () => {
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
    },
    onPointerCancel: () => {
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
    },
    onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault()
      const entry = pressTimersRef.current.get(id)
      if (entry) {
        window.clearTimeout(entry.timer)
        pressTimersRef.current.delete(id)
      }
      if (actionBusyId === null) onTrigger(true)
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if ((e.key === 'Enter' || e.key === ' ') && actionBusyId === null) {
        e.preventDefault()
        onTrigger(false)
      }
    },
  })

  const handlePinToTop = async (source: SourceSummary) => {
    try {
      await api.updateExploreSettings(source.id, { pinToTop: true })
      toast.success(`已置顶“${source.name}”`)
      await loadExploreSources()
      onSourcesChange()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '置顶失败')
    }
  }

  const handleDisableExplore = async (source: SourceSummary) => {
    const confirmed = await confirmDialog({
      title: '关闭发现功能',
      message: `关闭“${source.name}”的发现功能？（不影响搜书启用状态，可在书源编辑中重新开启）`,
      confirmLabel: '关闭',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.updateExploreSettings(source.id, { enabledExplore: false })
      toast.success(`已关闭“${source.name}”的发现`)
      if (activeSourceId === source.id) {
        setActiveSourceId(null)
        setActiveCatId(null)
        syncUrlSelection(null, null, true)
      }
      await loadExploreSources()
      onSourcesChange()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '关闭发现失败')
    }
  }

  const buildSourceMenuItems = (source: SourceSummary) => [
    ...(source.hasLogin
      ? [{
          key: 'login',
          label: '登录书源',
          icon: <Icon name="key" size={15} />,
          onClick: () => setLoginSource(source),
        }]
      : []),
    {
      key: 'refresh',
      label: '刷新分类',
      icon: <Icon name="refresh" size={15} />,
      onClick: () => {
        if (activeSourceId !== source.id) handleSelectSource(source)
        void loadCategories(source.id, true)
      },
    },
    {
      key: 'search',
      label: '单源搜书',
      icon: <Icon name="search" size={15} />,
      onClick: () => onSearchSource(source),
    },
    {
      key: 'edit',
      label: '编辑书源',
      icon: <Icon name="edit" size={15} />,
      onClick: () => onEditSource(source),
    },
    {
      key: 'pin',
      label: '置顶此源',
      icon: <Icon name="pin" size={15} />,
      onClick: () => void handlePinToTop(source),
    },
    {
      key: 'disable-explore',
      label: '关闭此源发现',
      icon: <Icon name="eyeOff" size={15} />,
      danger: true,
      dividerBefore: true,
      onClick: () => void handleDisableExplore(source),
    },
  ]

  const renderCategoryItem = (item: ExploreKindItem) => {
    const type = (item.type || 'url').toLowerCase()
    const label = item.displayTitle || item.title
    const isHeader = type === 'url' && !item.hasUrl
    const flexStyle = getFlexRowItemStyle(item.style ?? undefined, type, isHeader)
    const wrapBefore = Boolean(item.style?.layout_wrapBefore)

    const wrap = (node: React.ReactNode) => (
      <React.Fragment key={item.id}>
        {wrapBefore && <div className="m3-login-flex-break" aria-hidden="true" />}
        <div className="m3-login-flex-item" style={flexStyle}>
          {node}
        </div>
      </React.Fragment>
    )

    // 分组标题 / 分隔符（无 URL）
    if (isHeader) {
      if (!label.trim()) return null
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)
      return wrap(
        <div className="m3-explore-section-title" style={{ justifyContent }}>
          <span>{label}</span>
        </div>,
      )
    }

    if (type === 'url') {
      const isActive = activeCatId === item.id
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)
      return wrap(
        <button
          type="button"
          className={`m3-login-fillet-btn m3-explore-cat-btn${isActive ? ' m3-explore-cat-active' : ''}`}
          style={{ justifyContent }}
          aria-pressed={isActive}
          title={label}
          onClick={() => handleSelectCategory(item)}
        >
          <span className="m3-login-fillet-label">{label}</span>
        </button>,
      )
    }

    if (type === 'button') {
      const busy = actionBusyId === item.id
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)
      return wrap(
        <button
          type="button"
          className="m3-login-fillet-btn"
          style={{ justifyContent }}
          disabled={actionBusyId !== null}
          title={label}
          {...bindPressHandlers(item.id, isLong => {
            const textPatch: Record<string, string> = {}
            for (const c of categories) {
              if ((c.type || 'url').toLowerCase() === 'text' && infoMapRef.current[c.title] !== undefined) {
                textPatch[c.title] = infoMapRef.current[c.title]
              }
            }
            void handleControlAction(
              item,
              undefined,
              isLong,
              Object.keys(textPatch).length > 0 ? textPatch : undefined,
            )
          })}
        >
          {busy && (
            <M3eLoadingIndicator
              variant="uncontained"
              aria-label="Loading"
              className="m3-loading-indicator"
              style={
                {
                  '--m3e-loading-indicator-active-indicator-size': '14px',
                  '--m3e-loading-indicator-container-size': '14px',
                  width: '14px',
                  height: '14px',
                  flexShrink: 0,
                } as CSSProperties
              }
            />
          )}
          <span className="m3-login-fillet-label">{label}</span>
        </button>,
      )
    }

    if (type === 'toggle') {
      const chars = item.chars && item.chars.length > 0 ? item.chars : ['✓', '✗']
      const currentChar = infoMap[item.title] || item.default || chars[0] || ''
      const left = item.style?.layout_justifySelf !== 'right'
      const text = left ? `${currentChar}${label}` : `${label}${currentChar}`
      const busy = actionBusyId === item.id
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)
      return wrap(
        <button
          type="button"
          className="m3-login-fillet-btn m3-login-toggle-btn"
          style={{ justifyContent }}
          disabled={actionBusyId !== null}
          title={text}
          {...bindPressHandlers(item.id, isLong => {
            const cur = infoMapRef.current[item.title] || item.default || chars[0] || ''
            const nextChar = chars[(chars.indexOf(cur) + 1) % chars.length] ?? ''
            const nextMap = { ...infoMapRef.current, [item.title]: nextChar }
            setInfoMap(nextMap)
            infoMapRef.current = nextMap
            void handleControlAction(item, nextChar, isLong)
          })}
        >
          {busy && (
            <M3eLoadingIndicator
              variant="uncontained"
              aria-label="Loading"
              className="m3-loading-indicator"
              style={
                {
                  '--m3e-loading-indicator-active-indicator-size': '14px',
                  '--m3e-loading-indicator-container-size': '14px',
                  width: '14px',
                  height: '14px',
                  flexShrink: 0,
                } as CSSProperties
              }
            />
          )}
          <span className="m3-login-fillet-label">{text}</span>
        </button>,
      )
    }

    if (type === 'select') {
      const options = Array.from(new Set(item.chars ?? []))
      const currentVal = infoMap[item.title] || item.default || options[0] || ''
      return wrap(
        <M3eDropdown
          label={label}
          value={currentVal}
          disabled={actionBusyId !== null}
          aria-label={label}
          className="m3-select-inner"
          style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
          onChange={e => {
            const value = (e.currentTarget as M3eDropdownElement).value
            const nextValue = typeof value === 'string' ? value : ''
            if (nextValue !== currentVal) {
              const nextMap = { ...infoMapRef.current, [item.title]: nextValue }
              setInfoMap(nextMap)
              infoMapRef.current = nextMap
              void handleControlAction(item, nextValue, false)
            }
          }}
        >
          {(
            options.map(opt => ({ value: opt, label: opt })) as Array<{
              value: string
              label: string
              disabled?: boolean
            }>
          ).map(opt => (
            <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </M3eOption>
          ))}
        </M3eDropdown>,
      )
    }

    // type === 'text'
    const currentVal = infoMap[item.title] ?? ''
    const textAlign = mapFlexTextAlign(item.style?.layout_justifySelf)
    return wrap(
      <M3eTextField
        type="text"
        value={currentVal}
        label={label}
        onInput={event => {
          const nextVal = (event.currentTarget as M3eTextFieldElement).value
          const nextMap = { ...infoMapRef.current, [item.title]: nextVal }
          setInfoMap(nextMap)
          infoMapRef.current = nextMap
          const prevTimer = debounceTimersRef.current.get(item.id)
          if (prevTimer) window.clearTimeout(prevTimer)
          const timerId = window.setTimeout(() => {
            debounceTimersRef.current.delete(item.id)
            void handleControlAction(item, nextVal, false)
          }, 600)
          debounceTimersRef.current.set(item.id, timerId)
        }}
        className="m3-text-field"
        style={Object.assign({ width: '100%' } as CSSProperties, textAlign ? { textAlign } : undefined)}
      ></M3eTextField>,
    )
  }

  const isExactInShelf = (book: SearchResult) =>
    shelfExactKeys.has(exactShelfKey(book.sourceId, book.bookUrl))

  const isOtherSourceInShelf = (book: SearchResult) =>
    !isExactInShelf(book) && shelfTitleKeys.has(shelfKey(book.name, book.author))

  const mobileStep: 'sources' | 'categories' | 'books' = !activeSourceId
    ? 'sources'
    : activeCatId
      ? 'books'
      : 'categories'

  return (
    <div className="m3-stack m3-gap-4">
      <div className="m3-between m3-wrap m3-gap-2-5">
        <div className="m3-row-wrap">
          <h1 className="m3-title-lg m3-desktop-title">发现</h1>
          <span className="m3-tag m3-tag-tonal m3-tag-primary">
            <span className="m3-tag-label">{exploreSources.length} 源</span>
          </span>
          {allGroups.length > 0 && (
            <span className="m3-tag m3-tag-tonal m3-tag-neutral">
              <span className="m3-tag-label">{allGroups.length} 分组</span>
            </span>
          )}
        </div>
        <M3eButton
          variant="outlined"
          size="small"
          type="button"
          data-tone="neutral"
          className="m3-btn m3-btn-sm"
          onClick={e => {
            if (e.defaultPrevented) return
            void loadExploreSources()
          }}
        >
          <span slot="icon" className="m3-slot-icon">
            {<Icon name="refresh" size={15} />}
          </span>
          刷新列表
        </M3eButton>
      </div>

      <div
        className="m3-explore-layout"
        data-mobile-step={mobileStep}
        data-list-collapsed={listCollapsed ? 'true' : undefined}
      >
        {/* 左侧：支持发现的书源列表 */}
        <div className="m3-explore-sources-pane m3-surface-box m3-stack m3-gap-2-5">
          <M3eTextField
            type="text"
            value={query}
            placeholder="筛选发现源"
            aria-label="筛选发现源"
            clearable
            hideSubscript="always"
            onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
            className="m3-filter-field"
          >
            <span slot="prefix" className="m3-field-prefix-icon">
              {<Icon name="search" size={16} />}
            </span>
          </M3eTextField>

          {allGroups.length > 0 && (
            <M3eDropdown
              label="分组"
              value={encodeDropdownValue(groupFilter)}
              aria-label="按分组筛选发现源"
              hideSubscript="always"
              className="m3-filter-field"
              onChange={e => {
                const nextValue = decodeDropdownValue((e.currentTarget as M3eDropdownElement).value)
                if (nextValue !== groupFilter) {
                  setGroupFilter(nextValue)
                }
              }}
            >
              {(
                [
                  { value: '', label: `全部分组 (${exploreSources.length})` },
                  ...allGroups.map(g => ({
                    value: g,
                    label: `${g} (${exploreSources.filter(s => splitSourceGroups(s.group).some(tok => tok.toLowerCase() === g.toLowerCase())).length})`,
                  })),
                  {
                    value: UNGROUPED_SOURCE_GROUP,
                    label: `未分组 (${exploreSources.filter(s => splitSourceGroups(s.group).length === 0).length})`,
                  },
                ] as Array<{ value: string; label: string; disabled?: boolean }>
              ).map(opt => (
                <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
                  {opt.label}
                </M3eOption>
              ))}
            </M3eDropdown>
          )}

          <div className="m3-sources-list-scroll">
            {sourcesLoading ? (
              <div className="m3-row" style={{ justifyContent: 'center', padding: '32px 0', gap: 8 }}>
                <M3eLoadingIndicator
                  variant="uncontained"
                  aria-label="Loading"
                  className="m3-loading-indicator"
                  style={
                    {
                      '--m3e-loading-indicator-active-indicator-size': '20px',
                      '--m3e-loading-indicator-container-size': '20px',
                      width: '20px',
                      height: '20px',
                      flexShrink: 0,
                    } as CSSProperties
                  }
                />
                <span className="m3-body-sm m3-muted">加载中…</span>
              </div>
            ) : filteredSources.length === 0 ? (
              <div className="m3-muted m3-body-sm" style={{ padding: '24px 12px', textAlign: 'center' }}>
                暂无支持发现的书源
              </div>
            ) : (
              <div role="list" className="m3-list">
                {filteredSources.map(source => {
                  const isCurrent = activeSourceId === source.id
                  const typeTag = sourceTypeLabel(source.bookSourceType)
                  return (
                    <div
                      key={source.id}
                      role="listitem"
                      className={[
                        'm3-list-item',
                        isCurrent && 'm3-list-item-active',
                        'm3-list-item-rounded',
                        'm3-list-item-clickable',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <button
                        type="button"
                        className="m3-list-item-trigger"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          handleSelectSource(source)
                        }}
                      >
                        <span className="m3-list-item-content">
                          <span className="m3-list-item-headline">
                            <span className="m3-truncate m3-block">{source.name}</span>
                          </span>
                          <span className="m3-list-item-desc">{source.group || source.url}</span>
                        </span>
                      </button>
                      <span className="m3-list-item-end">
                        {
                          <span
                            className="m3-row"
                            style={{ gap: 4, alignItems: 'center' }}
                            onClick={e => e.stopPropagation()}
                          >
                            {typeTag && (
                              <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                <span className="m3-tag-label">{typeTag}</span>
                              </span>
                            )}
                            {source.hasLogin && (
                              <span className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs">
                                <span className="m3-tag-label">登录</span>
                              </span>
                            )}
                            <span
                              className="m3-dropdown-root"
                              style={{ display: 'inline-flex', position: 'relative' }}
                            >
                              <span
                                className="m3-dropdown-trigger"
                                style={{ display: 'inline-flex' }}
                                onClick={e => {
                                  if (e.defaultPrevented) return
                                  const t = e.currentTarget as HTMLElement | null
                                  if (!t) return
                                  const root = t.parentElement as HTMLElement
                                  const menu = root.querySelector(':scope > m3e-menu') as
                                    (HTMLElement & { toggle?: (t: HTMLElement) => Promise<void> }) | null
                                  if (menu && menu.toggle) void menu.toggle(t)
                                }}
                                onKeyDown={e => {
                                  if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                                    const t = e.currentTarget as HTMLElement | null
                                    if (!t) return
                                    const menu = (t.parentElement as HTMLElement).querySelector(
                                      ':scope > m3e-menu',
                                    ) as
                                      | (HTMLElement & {
                                          isOpen?: boolean
                                          show?: (t: HTMLElement) => Promise<void>
                                        })
                                      | null
                                    if (menu && !menu.isOpen && menu.show) {
                                      e.preventDefault()
                                      void menu.show(t)
                                    }
                                  }
                                }}
                              >
                                {
                                  <M3eIconButton
                                    variant="standard"
                                    size="extra-small"
                                    title="书源操作"
                                    aria-label="书源操作"
                                    className="m3-icon-btn m3-icon-btn-sm"
                                  >
                                    <Icon name="more" size={16} />
                                  </M3eIconButton>
                                }
                              </span>
                              <M3eMenu positionX="before" positionY="below">
                                {(
                                  buildSourceMenuItems(source) as Array<{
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
                          </span>
                        }
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* 右侧：分类面板 + 发现书籍结果 */}
        <div className="m3-explore-content-pane m3-stack m3-gap-3-5">
          {!activeSource ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card m3-sources-empty">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="compass" size={26} />}</div>
                  <div className="m3-empty-title">{'选择左侧书源开始发现'}</div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <>
              <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-explore-header-card">
                <div className="m3-card-body">
                  <div className="m3-between m3-wrap m3-gap-2-5">
                    <div className="m3-row m3-explore-heading">
                      <div className="m3-mobile-only">
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          title="返回"
                          aria-label="返回"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            handleMobileBack?.()
                          }}
                        >
                          <Icon name="arrowLeft" size={18} />
                        </M3eIconButton>
                      </div>
                      <div className="m3-desktop-only">
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          toggle
                          selected={listCollapsed}
                          title={listCollapsed ? '展开源列表' : '收起源列表'}
                          aria-label={listCollapsed ? '展开源列表' : '收起源列表'}
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setListCollapsed(v => !v)
                          }}
                        >
                          <Icon name="panelLeft" size={18} />
                        </M3eIconButton>
                      </div>
                      <div className="m3-stack m3-flex-1 m3-gap-0-5">
                        <div className="m3-row-wrap m3-gap-1-5">
                          <span className="m3-title-md m3-truncate">{activeSource.name}</span>
                          {activeCatId && activeCategoryTitle && (
                            <span className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs">
                              <span className="m3-tag-label">{activeCategoryTitle}</span>
                            </span>
                          )}
                          {catCached && !catLoading && (
                            <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                              <span className="m3-tag-label">已缓存</span>
                            </span>
                          )}
                        </div>
                        {activeSource.group && (
                          <span className="m3-body-xs m3-muted m3-truncate">{activeSource.group}</span>
                        )}
                      </div>
                    </div>

                    <div className="m3-row-wrap" style={{ gap: 6, alignItems: 'center' }}>
                      {activeSource.hasLogin && (
                        <M3eButton
                          variant="tonal"
                          size="extra-small"
                          type="button"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setLoginSource(activeSource)
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="key" size={14} />}
                          </span>
                          登录
                        </M3eButton>
                      )}
                      <M3eButton
                        variant="outlined"
                        size="extra-small"
                        type="button"
                        loading={catLoading}
                        data-tone="neutral"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented || catLoading) return
                          void loadCategories(activeSource.id, true)
                        }}
                      >
                        <M3eLoadingIndicator slot="loading-indicator" />
                        <span slot="icon" className="m3-slot-icon">
                          {<Icon name="refresh" size={14} />}
                        </span>
                        刷新分类
                      </M3eButton>
                      {activeCatId && (
                        <div className="m3-desktop-only">
                          <M3eButton
                            variant="text"
                            size="extra-small"
                            type="button"
                            data-tone="neutral"
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              setCategoriesCollapsed(v => !v)
                            }}
                          >
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name={categoriesCollapsed ? 'chevronDown' : 'chevronRight'} size={14} />}
                            </span>
                            {categoriesCollapsed ? '展开分类' : '收起分类'}
                          </M3eButton>
                        </div>
                      )}
                      <span
                        className="m3-dropdown-root"
                        style={{ display: 'inline-flex', position: 'relative' }}
                      >
                        <span
                          className="m3-dropdown-trigger"
                          style={{ display: 'inline-flex' }}
                          onClick={e => {
                            if (e.defaultPrevented) return
                            const t = e.currentTarget as HTMLElement | null
                            if (!t) return
                            const root = t.parentElement as HTMLElement
                            const menu = root.querySelector(':scope > m3e-menu') as
                              (HTMLElement & { toggle?: (t: HTMLElement) => Promise<void> }) | null
                            if (menu && menu.toggle) void menu.toggle(t)
                          }}
                          onKeyDown={e => {
                            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                              const t = e.currentTarget as HTMLElement | null
                              if (!t) return
                              const menu = (t.parentElement as HTMLElement).querySelector(
                                ':scope > m3e-menu',
                              ) as
                                | (HTMLElement & {
                                    isOpen?: boolean
                                    show?: (t: HTMLElement) => Promise<void>
                                  })
                                | null
                              if (menu && !menu.isOpen && menu.show) {
                                e.preventDefault()
                                void menu.show(t)
                              }
                            }
                          }}
                        >
                          {
                            <M3eIconButton
                              variant="standard"
                              size="extra-small"
                              title="更多操作"
                              aria-label="更多操作"
                              className="m3-icon-btn m3-icon-btn-sm"
                            >
                              <Icon name="more" size={18} />
                            </M3eIconButton>
                          }
                        </span>
                        <M3eMenu positionX="before" positionY="below">
                          {(
                            buildSourceMenuItems(activeSource) as Array<{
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
                    </div>
                  </div>
                </div>
              </M3eCard>

              {/* 分类面板 */}
              <div
                className={`m3-explore-categories-wrap${categoriesCollapsed && activeCatId ? ' m3-explore-cat-collapsed' : ''}`}
              >
                <M3eCard
                  variant="outlined"
                  className="m3-card m3-card-outlined"
                  style={{ '--legado-card-padding': '14px' } as CSSProperties}
                >
                  <div className="m3-card-body">
                    {catLoading ? (
                      <div className="m3-row" style={{ justifyContent: 'center', padding: '24px 0', gap: 8 }}>
                        <M3eLoadingIndicator
                          variant="uncontained"
                          aria-label="Loading"
                          className="m3-loading-indicator"
                          style={
                            {
                              '--m3e-loading-indicator-active-indicator-size': '20px',
                              '--m3e-loading-indicator-container-size': '20px',
                              width: '20px',
                              height: '20px',
                              flexShrink: 0,
                            } as CSSProperties
                          }
                        />
                        <span className="m3-body-sm m3-muted">解析发现分类…</span>
                      </div>
                    ) : catError ? (
                      <div className="m3-card m3-alert-card m3-alert-error">
                        <div role="alert" className="m3-alert">
                          <div className="m3-alert-body">
                            <div className="m3-alert-content">{catError}</div>
                          </div>
                          <div className="m3-alert-action">
                            {
                              <div className="m3-row m3-gap-1-5">
                                {activeSource.hasLogin && (
                                  <M3eButton
                                    variant="tonal"
                                    size="extra-small"
                                    type="button"
                                    className="m3-btn m3-btn-xs"
                                    onClick={e => {
                                      if (e.defaultPrevented) return
                                      setLoginSource(activeSource)
                                    }}
                                  >
                                    登录
                                  </M3eButton>
                                )}
                                <M3eButton
                                  variant="outlined"
                                  size="extra-small"
                                  type="button"
                                  data-tone="neutral"
                                  className="m3-btn m3-btn-xs"
                                  onClick={e => {
                                    if (e.defaultPrevented) return
                                    void loadCategories(activeSource.id, true)
                                  }}
                                >
                                  重试
                                </M3eButton>
                              </div>
                            }
                          </div>
                        </div>
                      </div>
                    ) : categories.length === 0 ? (
                      <div className="m3-muted m3-body-sm" style={{ padding: '20px 0', textAlign: 'center' }}>
                        该书源暂未返回发现分类
                      </div>
                    ) : (
                      <div className="m3-login-flexbox">
                        {categories.map(item => renderCategoryItem(item))}
                      </div>
                    )}
                  </div>
                </M3eCard>
              </div>

              {/* 书籍列表区域 */}
              {activeCatId && (
                <div className="m3-explore-books-wrap m3-stack">
                  <div className="m3-between m3-wrap m3-gap-2">
                    <div className="m3-row-wrap">
                      <span className="m3-title-sm">{activeCategoryTitle || '发现结果'}</span>
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                        <span className="m3-tag-label">{books.length} 本</span>
                      </span>
                    </div>
                    <div className="m3-row m3-gap-1-5">
                      <M3eButton
                        variant="outlined"
                        size="extra-small"
                        type="button"
                        disabled={booksLoading}
                        data-tone="neutral"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented || booksLoading) return
                          setPageJumpInput(String(booksPage))
                          setPageJumpOpen(true)
                        }}
                      >
                        第 {booksPage} 页
                      </M3eButton>
                      <M3eButton
                        variant="text"
                        size="extra-small"
                        type="button"
                        disabled={booksLoading}
                        data-tone="neutral"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented || booksLoading) return
                          void loadBooks(activeSource.id, activeCatId, 1, false)
                        }}
                      >
                        <span slot="icon" className="m3-slot-icon">
                          {<Icon name="refresh" size={14} />}
                        </span>
                        刷新
                      </M3eButton>
                    </div>
                  </div>

                  {booksError && books.length === 0 && (
                    <div className="m3-card m3-alert-card m3-alert-error">
                      <div role="alert" className="m3-alert">
                        <div className="m3-alert-body">
                          <div className="m3-alert-content">{booksError}</div>
                        </div>
                        <div className="m3-alert-action">
                          {
                            <M3eButton
                              variant="outlined"
                              size="extra-small"
                              type="button"
                              data-tone="neutral"
                              className="m3-btn m3-btn-xs"
                              onClick={e => {
                                if (e.defaultPrevented) return
                                void loadBooks(activeSource.id, activeCatId, 1, false)
                              }}
                            >
                              重试
                            </M3eButton>
                          }
                        </div>
                      </div>
                    </div>
                  )}

                  {booksLoading && books.length === 0 ? (
                    <div className="m3-row" style={{ justifyContent: 'center', padding: '40px 0', gap: 10 }}>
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
                      <span className="m3-body-sm m3-muted">获取发现书籍…</span>
                    </div>
                  ) : books.length === 0 ? (
                    booksError ? null : (
                      <M3eCard variant="filled" className="m3-card m3-empty-card">
                        <div className="m3-card-body m3-empty-card-body">
                          <div className="m3-empty">
                            <div className="m3-empty-icon">{<Icon name="book" size={24} />}</div>
                            <div className="m3-empty-title">{'当前分类暂无书籍'}</div>
                          </div>
                        </div>
                      </M3eCard>
                    )
                  ) : (
                    <>
                      <div className="m3-explore-books-grid">
                        {books.map(book => {
                          const inShelf = isExactInShelf(book)
                          const otherInShelf = isOtherSourceInShelf(book)
                          const cleanName = cleanTitle(book.name) || book.name
                          const author = cleanAuthor(book.author) || book.author
                          return (
                            <M3eCard
                              key={book.bookUrl}
                              variant="outlined"
                              actionable={true}
                              className="m3-card m3-card-outlined m3-explore-book-card"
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
                                setDetailBook(book)
                              }}
                            >
                              <div className="m3-card-body">
                                <div className="m3-row" style={{ alignItems: 'flex-start', gap: 12 }}>
                                  <div
                                    style={{ width: 64, flexShrink: 0, position: 'relative' }}
                                    className="legado-cover-frame"
                                  >
                                    <BookCover coverUrl={book.coverUrl} name={cleanName} />
                                    <ShelfKindTag bookKind={book.bookKind} />
                                  </div>
                                  <div className="m3-stack m3-flex-1 m3-gap-1">
                                    <div className="m3-between" style={{ gap: 6, alignItems: 'flex-start' }}>
                                      <span className="m3-title-sm m3-truncate">{cleanName}</span>
                                      {inShelf && (
                                        <span className="m3-tag m3-tag-tonal m3-tag-success m3-tag-xs">
                                          <span className="m3-tag-label">在架</span>
                                        </span>
                                      )}
                                      {otherInShelf && (
                                        <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                          <span className="m3-tag-label">他源在架</span>
                                        </span>
                                      )}
                                    </div>
                                    <span className="m3-body-xs m3-muted m3-truncate">
                                      {author || '未知作者'}
                                    </span>
                                    <div className="m3-row-wrap m3-gap-1">
                                      {book.kind && (
                                        <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                          <span className="m3-tag-label">{book.kind}</span>
                                        </span>
                                      )}
                                      {book.wordCount && (
                                        <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                          <span className="m3-tag-label">{book.wordCount}</span>
                                        </span>
                                      )}
                                    </div>
                                    {book.lastChapter && (
                                      <span className="m3-body-xs m3-muted m3-truncate">
                                        {book.lastChapter}
                                      </span>
                                    )}
                                    {book.intro && (
                                      <span className="m3-body-xs m3-muted m3-clamp-2">{book.intro}</span>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </M3eCard>
                          )
                        })}
                      </div>

                      <div
                        ref={loadMoreSentinelRef}
                        className="m3-row"
                        style={{ justifyContent: 'center', padding: '8px 0 16px', minHeight: 40 }}
                      >
                        {booksError ? (
                          <div className="m3-card m3-alert-card m3-alert-error">
                            <div role="alert" className="m3-alert">
                              <div className="m3-alert-body">
                                <div className="m3-alert-content">{booksError}</div>
                              </div>
                              <div className="m3-alert-action">
                                {
                                  <M3eButton
                                    variant="outlined"
                                    size="extra-small"
                                    type="button"
                                    data-tone="neutral"
                                    className="m3-btn m3-btn-xs"
                                    onClick={e => {
                                      if (e.defaultPrevented) return
                                      void loadBooks(activeSource.id, activeCatId, booksRetryPage, true)
                                    }}
                                  >
                                    重试
                                  </M3eButton>
                                }
                              </div>
                            </div>
                          </div>
                        ) : booksHasMore ? (
                          booksLoading ? (
                            <div className="m3-row m3-body-sm m3-muted">
                              <M3eLoadingIndicator
                                variant="uncontained"
                                aria-label="Loading"
                                className="m3-loading-indicator"
                                style={
                                  {
                                    '--m3e-loading-indicator-active-indicator-size': '16px',
                                    '--m3e-loading-indicator-container-size': '16px',
                                    width: '16px',
                                    height: '16px',
                                    flexShrink: 0,
                                  } as CSSProperties
                                }
                              />
                              <span>正在加载第 {booksPage + 1} 页…</span>
                            </div>
                          ) : (
                            <M3eButton
                              variant="tonal"
                              size="small"
                              type="button"
                              loading={booksLoading}
                              className="m3-btn m3-btn-sm"
                              onClick={e => {
                                if (e.defaultPrevented || booksLoading) return
                                void loadBooks(activeSource.id, activeCatId, booksPage + 1, true)
                              }}
                            >
                              <M3eLoadingIndicator slot="loading-indicator" />
                              加载第 {booksPage + 1} 页
                            </M3eButton>
                          )
                        ) : (
                          <span className="m3-body-xs m3-muted">已加载全部内容</span>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 跳页弹窗（对齐 Android ExploreShowActivity） */}
      <M3eDialog
        open={pageJumpOpen}
        className="m3-dialog m3-dialog-sm  "
        onClosed={() => {
          if (pageJumpOpen) (() => setPageJumpOpen(false))()
        }}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {'跳转到指定页'}
        </div>
        <div className="m3-dialog-body">
          <M3eTextField
            type="text"
            value={pageJumpInput}
            label="页码"
            onInput={event => setPageJumpInput?.((event.currentTarget as M3eTextFieldElement).value)}
            onKeyDown={e => {
              if (e.defaultPrevented) return
              if (e.key === 'Enter' && activeSource && activeCatId) {
                const target = Math.max(1, Number.parseInt(pageJumpInput, 10) || 1)
                setPageJumpOpen(false)
                void loadBooks(activeSource.id, activeCatId, target, false)
              }
            }}
            ref={(el: any) => {
              if (el && Boolean(true)) {
                window.setTimeout(() => {
                  el.focus?.()
                }, 60)
              }
            }}
            className="m3-text-field"
            style={{ width: '100%' } as CSSProperties}
            {...({ min: String(1), max: String(999), inputmode: 'decimal' } as Record<
              string,
              string | undefined
            >)}
          ></M3eTextField>
        </div>
        <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
          {
            <>
              <M3eButton
                variant="text"
                size="small"
                type="button"
                data-tone="neutral"
                className="m3-btn m3-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setPageJumpOpen(false)
                }}
              >
                取消
              </M3eButton>
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn m3-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  const target = Math.max(1, Number.parseInt(pageJumpInput, 10) || 1)
                  setPageJumpOpen(false)
                  if (activeSource && activeCatId) {
                    void loadBooks(activeSource.id, activeCatId, target, false)
                  }
                }}
              >
                跳转
              </M3eButton>
            </>
          }
        </div>
      </M3eDialog>

      {detailBook && (
        <ExploreBookDetailModal
          result={detailBook}
          source={activeSource ?? undefined}
          inShelfInitial={isExactInShelf(detailBook)}
          onRead={book => {
            setDetailBook(null)
            onRead(book)
          }}
          onOpenShelf={() => {
            setDetailBook(null)
            onOpenShelf()
          }}
          onShelfChanged={() => void loadShelfIndex()}
          onClose={() => setDetailBook(null)}
        />
      )}

      {loginSource && (
        <SourceLoginModal
          sourceId={loginSource.id}
          sourceName={loginSource.name}
          onClose={() => {
            const targetId = loginSource.id
            setLoginSource(null)
            if (activeSourceId === targetId) {
              void loadCategories(targetId, true)
            }
          }}
          onToast={toast.show}
        />
      )}

      {webViewState && (
        <SourceWebViewModal
          sourceId={webViewState.source.id}
          sourceName={webViewState.source.name}
          startUrl={webViewState.url}
          onClose={() => setWebViewState(null)}
          onToast={toast.show}
          onSettingsSaved={() => {
            if (activeSourceId === webViewState.source.id) {
              void loadCategories(webViewState.source.id, true)
            }
          }}
          onLoggedIn={() => {
            if (activeSourceId === webViewState.source.id) {
              void loadCategories(webViewState.source.id, true)
            }
          }}
        />
      )}
    </div>
  )
}
