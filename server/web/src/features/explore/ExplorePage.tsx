import { M3eBadge } from '@m3e/react/badge'
import { M3eChip, M3eChipSet, M3eFilterChip, M3eFilterChipSet } from '@m3e/react/chips'
import { M3eCallout } from '@m3e/react/callout'
import React from 'react'
import { useId, useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eIcon } from '@m3e/react/icon'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import {
  api,
  ExploreKindItem,
  SearchResult,
  SourceSummary,
  UNGROUPED_SOURCE_GROUP,
} from '../../api'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { BookCover } from '../../BookCover'
import { pushHistoryUrl, replaceHistoryUrl } from '../../appHistory'
import { confirmDialog } from '../../ConfirmDialog'
import '../../icons'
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
import { GroupMenuButton, LgwEmptyState, ShapeIcon, StatusPill } from '../../ui/EntityPrimitives'

import { ExploreBookDetailModal } from './ExploreBookDetailModal'
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'

const isHttpUrl = (val?: string | null) => Boolean(val && /^https?:\/\//i.test(val.trim()))

function isInteractiveCardTarget(event: Event) {
  const path = event.composedPath ? event.composedPath() : [event.target]
  for (const node of path) {
    if (node === event.currentTarget) break
    if (node instanceof HTMLElement) {
      if (
        node.closest('m3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-menu-item') ||
        node.tagName === 'BUTTON' ||
        node.tagName === 'INPUT'
      ) {
        return true
      }
    }
  }
  return false
}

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
  const menuId = useId()
  const [exploreSources, setExploreSources] = useState<SourceSummary[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')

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
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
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
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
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
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault()
      const entry = pressTimersRef.current.get(id)
      if (entry) {
        window.clearTimeout(entry.timer)
        pressTimersRef.current.delete(id)
      }
      if (actionBusyId === null) onTrigger(true)
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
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
          icon: <M3eIcon variant="rounded" name="key" />,
          onClick: () => setLoginSource(source),
        }]
      : []),
    {
      key: 'refresh',
      label: '刷新分类',
      icon: <M3eIcon variant="rounded" name="refresh" />,
      onClick: () => {
        if (activeSourceId !== source.id) handleSelectSource(source)
        void loadCategories(source.id, true)
      },
    },
    {
      key: 'search',
      label: '单源搜书',
      icon: <M3eIcon variant="rounded" name="search" />,
      onClick: () => onSearchSource(source),
    },
    {
      key: 'edit',
      label: '编辑书源',
      icon: <M3eIcon variant="rounded" name="edit" />,
      onClick: () => onEditSource(source),
    },
    {
      key: 'pin',
      label: '置顶此源',
      icon: <M3eIcon variant="rounded" name="pin_drop" />,
      onClick: () => void handlePinToTop(source),
    },
    {
      key: 'disable-explore',
      label: '关闭此源发现',
      icon: <M3eIcon variant="rounded" name="visibility_off" />,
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
    const textAlign = mapFlexTextAlign(item.style?.layout_justifySelf)
    const buttonTextAlign = item.style?.layout_justifySelf === 'flex_start' ? 'left' : (textAlign ?? 'center')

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
      return wrap(
        <M3eButton
          type="button"
          variant={isActive ? 'tonal' : 'outlined'}
          size="small"
          className="m3-source-control"
          aria-pressed={isActive}
          title={label}
          onClick={() => handleSelectCategory(item)}
        >
          <span className="m3-truncate m3-source-control-label" style={{ textAlign: buttonTextAlign }}>{label}</span>
        </M3eButton>,
      )
    }

    if (type === 'button') {
      const busy = actionBusyId === item.id
      return wrap(
        <M3eButton
          type="button"
          variant="filled"
          size="small"
          className="m3-source-control"
          loading={busy}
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
          <M3eLoadingIndicator slot="loading-indicator" />
          <span className="m3-truncate m3-source-control-label" style={{ textAlign: buttonTextAlign }}>{label}</span>
        </M3eButton>,
      )
    }

    if (type === 'toggle') {
      const chars = item.chars && item.chars.length > 0 ? item.chars : ['✓', '✗']
      const currentChar = infoMap[item.title] || item.default || chars[0] || ''
      const left = item.style?.layout_justifySelf !== 'right'
      const text = left ? `${currentChar}${label}` : `${label}${currentChar}`
      const busy = actionBusyId === item.id
      return wrap(
        <M3eButton
          type="button"
          variant="tonal"
          size="small"
          className="m3-source-control"
          loading={busy}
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
          <M3eLoadingIndicator slot="loading-indicator" />
          <span className="m3-truncate m3-source-control-label" style={{ textAlign: buttonTextAlign }}>{text}</span>
        </M3eButton>,
      )
    }

    if (type === 'select') {
      const options = Array.from(new Set(item.chars ?? []))
      const currentVal = infoMap[item.title] || item.default || options[0] || ''
      return wrap(
        <M3eDropdown floatLabel="always"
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


  return (
    <div className="m3-stack m3-gap-4">
      

      {!activeSource ? (
        <>
          <div className="lgw-view-toolbar">
            <div className="lgw-view-toolbar-left">
              <M3eSearchBar
                className="lgw-search-bar"
                clearable
                clearLabel="清空"
                onClear={() => setQuery('')}
              >
                <M3eIcon slot="leading" variant="rounded" name="search" />
                <input
                  slot="input"
                  type="text"
                  aria-label="筛选发现源"
                  placeholder="搜索发现源名称、分组或 URL…"
                  value={query}
                  autoComplete="off"
                  onChange={event => setQuery(event.currentTarget.value)}
                />
              </M3eSearchBar>

              <M3eFilterChipSet className="lgw-filter-chip-strip" aria-label="按分组筛选发现源">
                <M3eFilterChip
                  selected={groupFilter === ''}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={() => setGroupFilter('')}
                >
                  {`全部 (${exploreSources.length})`}
                </M3eFilterChip>
              </M3eFilterChipSet>

              <GroupMenuButton
                options={[
                  ...allGroups.map(g => ({
                    value: g,
                    label: g,
                    count: exploreSources.filter(src => splitSourceGroups(src.group).some(tok => tok.toLowerCase() === g.toLowerCase())).length,
                  })),
                  ...(exploreSources.some(src => splitSourceGroups(src.group).length === 0)
                    ? [{ value: UNGROUPED_SOURCE_GROUP, label: '未分组', count: exploreSources.filter(src => splitSourceGroups(src.group).length === 0).length }]
                    : []),
                ]}
                totalCount={exploreSources.length}
                selected={groupFilter}
                onSelect={setGroupFilter}
                allLabel="全部分组"
              />
            </div>

            <div className="lgw-view-toolbar-actions">
              <M3eButton variant="tonal" type="button" disabled={sourcesLoading} onClick={() => void loadExploreSources()}>
                <M3eLoadingIndicator slot="loading-indicator" />
                <M3eIcon slot="icon" variant="rounded" name="refresh" />
                刷新列表
              </M3eButton>
            </div>
          </div>

          {sourcesLoading ? (
            <div className="lgw-empty-state" role="status">
              <M3eLoadingIndicator />
              <p>正在加载支持发现的书源…</p>
            </div>
          ) : exploreSources.length === 0 ? (
            <LgwEmptyState
              icon="explore"
              shape="9-sided-cookie"
              title="暂无开启发现的书源"
              description="在书源设置中开启「发现」并填写发现规则后，即可按分类浏览书籍。"
              action={
                <M3eButton variant="tonal" onClick={() => void loadExploreSources()}>
                  重新加载
                </M3eButton>
              }
            />
          ) : filteredSources.length === 0 ? (
            <LgwEmptyState
              icon="search"
              shape="4-leaf-clover"
              title="没有匹配的发现源"
              description="尝试清空搜索关键字或切换分组筛选。"
              action={
                <M3eButton variant="tonal" onClick={() => { setQuery(''); setGroupFilter('') }}>
                  重置筛选
                </M3eButton>
              }
            />
          ) : (
            <div className="lgw-card-grid">
              {filteredSources.map(source => {
                const typeTag = sourceTypeLabel(source.bookSourceType)
                const encodedId = Array.from(source.id, char => char.codePointAt(0)!.toString(16)).join('-')
                const sourceMenuId = `${menuId}-source-${encodedId}`
                return (
                  <M3eCard
                    key={source.id}
                    variant="outlined"
                    className="lgw-entity-card"
                    style={{ cursor: 'pointer' }}
                    onClick={e => {
                      if (isInteractiveCardTarget(e)) return
                      handleSelectSource(source)
                    }}
                  >
                    <div className="lgw-entity-header">
                      <div className="lgw-entity-title-row">
                        <ShapeIcon
                          icon={source.bookSourceType === 2 ? 'image' : 'explore'}
                          shape={source.bookSourceType === 2 ? 'pill' : '4-leaf-clover'}
                          tone={source.bookSourceType === 2 ? 'secondary' : 'primary'}
                        />
                        <div className="lgw-entity-names">
                          <span className="lgw-entity-name">{source.name}</span>
                          <span className="lgw-entity-sub lgw-mono" title={source.url}>{source.url}</span>
                        </div>
                      </div>
                      {source.hasLogin ? <StatusPill tone="primary">需登录</StatusPill> : null}
                    </div>

                    <div className="lgw-entity-body">
                      <M3eChipSet>
                        <M3eChip variant="elevated">
                          <M3eIcon slot="icon" variant="rounded" name="folder" />
                          {source.group ? (splitSourceGroups(source.group)[0] || source.group) : '未分组'}
                        </M3eChip>
                        {typeTag ? <M3eChip>{typeTag}</M3eChip> : null}
                      </M3eChipSet>
                    </div>

                    <div className="lgw-entity-actions" onClick={e => e.stopPropagation()}>
                      <div className="lgw-action-row">
                        <M3eButton variant="tonal" type="button" onClick={() => handleSelectSource(source)}>
                          <M3eIcon slot="icon" variant="rounded" name="explore" />
                          浏览发现
                        </M3eButton>
                        <M3eButton variant="outlined" type="button" onClick={() => onSearchSource(source)}>
                          <M3eIcon slot="icon" variant="rounded" name="search" />
                          单源搜书
                        </M3eButton>
                      </div>
                      <div className="lgw-action-end">
                        <M3eIconButton aria-label={`${source.name} 更多操作`} onKeyDown={openMenuOnArrowDown}>
                          <M3eIcon variant="rounded" name="more_vert" />
                          <M3eMenuTrigger htmlFor={sourceMenuId} />
                        </M3eIconButton>
                        <M3eMenu id={sourceMenuId} positionX="before" positionY="below">
                          {(buildSourceMenuItems(source) as Array<{
                            key: string
                            label: string
                            icon?: ReactNode
                            danger?: boolean
                            disabled?: boolean
                            dividerBefore?: boolean
                            onClick: () => void
                          }>).map(item => (
                            <Fragment key={item.key}>
                              {item.dividerBefore ? <M3eMenuGap /> : null}
                              <M3eMenuItem
                                disabled={item.disabled}
                                className={item.danger ? 'm3-menu-item-danger' : undefined}
                                onClick={() => { if (!item.disabled) item.onClick() }}
                              >
                                <span slot="icon" className="m3-menu-item-icon">{item.icon}</span>
                                {item.label}
                              </M3eMenuItem>
                            </Fragment>
                          ))}
                        </M3eMenu>
                      </div>
                    </div>
                  </M3eCard>
                )
              })}
            </div>
          )}
        </>
      ) : (
        <div className="m3-stack" style={{ gap: 20 }}>
          <div className="lgw-drill-bar">
            <div className="lgw-drill-back">
              <M3eButton
                variant="text"
                type="button"
                onClick={() => {
                  setActiveSourceId(null)
                  setActiveCatId(null)
                  syncUrlSelection(null, null)
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="arrow_back" />
                全部发现源
              </M3eButton>
            </div>
            <div className="lgw-filter-chip-strip" style={{ flex: '1 1 260px', justifyContent: 'flex-end' }}>
              {filteredSources.slice(0, 4).map(s => (
                <M3eFilterChip
                  key={s.id}
                  selected={s.id === activeSource.id}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={() => handleSelectSource(s)}
                >
                  {s.name}
                </M3eFilterChip>
              ))}
            </div>
          </div>

          <div className="m3-explore-content-pane m3-stack m3-gap-3-5">
          <M3eCard variant="outlined" className="lgw-entity-card lgw-explore-drill-card">
                <div className="lgw-entity-header">
                  <div className="lgw-entity-title-row">
                    <ShapeIcon icon="explore" shape="4-leaf-clover" tone="primary" />
                    <div className="lgw-entity-names">
                      <span className="lgw-entity-name">{activeSource.name}</span>
                      <span className="lgw-entity-sub" title={activeSource.url || undefined}>
                        {activeSource.url || '发现源'}
                      </span>
                    </div>
                  </div>
                  <div className="lgw-entity-header-side" style={{ flexWrap: 'wrap' }}>
                    {activeCatId && activeCategoryTitle && (
                      <StatusPill tone="primary">{activeCategoryTitle}</StatusPill>
                    )}
                    {catCached && !catLoading && (
                      <StatusPill tone="off">已缓存</StatusPill>
                    )}
                  </div>
                </div>

                <div className="lgw-entity-actions lgw-explore-source-actions">
                  <div className="lgw-action-row">
                    {activeSource.hasLogin && (
                      <M3eButton
                        variant="tonal"
                        size="small"
                        type="button"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setLoginSource(activeSource)
                        }}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="key" />
                        登录
                      </M3eButton>
                    )}
                    <M3eButton
                      variant="tonal"
                      size="small"
                      type="button"
                      loading={catLoading}
                      onClick={e => {
                        if (e.defaultPrevented || catLoading) return
                        void loadCategories(activeSource.id, true)
                      }}
                    >
                      <M3eIcon slot="icon" variant="rounded" name="refresh" />
                      <M3eLoadingIndicator slot="loading-indicator" />
                      刷新分类
                    </M3eButton>
                    {activeCatId && (
                      <M3eButton
                        variant="text"
                        size="small"
                        type="button"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setCategoriesCollapsed(v => !v)
                        }}
                      >
                        {categoriesCollapsed ? '展开分类' : '收起分类'}
                        <M3eIcon
                          slot="trailing-icon"
                          variant="rounded"
                          name={categoriesCollapsed ? 'keyboard_arrow_down' : 'keyboard_arrow_up'}
                        />
                      </M3eButton>
                    )}
                  </div>
                  <div className="lgw-action-end">
                    <M3eIconButton
                      variant="standard"
                      title="更多操作"
                      aria-label="更多操作"
                      onKeyDown={openMenuOnArrowDown}
                    >
                      <M3eIcon variant="rounded" name="more_horiz" />
                      <M3eMenuTrigger htmlFor={`${menuId}-active-source`} />
                    </M3eIconButton>
                    <M3eMenu id={`${menuId}-active-source`} positionX="before" positionY="below">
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
                  </div>
                </div>

              <div
                className={`m3-explore-categories-wrap${categoriesCollapsed && activeCatId ? ' m3-explore-cat-collapsed' : ''}`}
              >
                <div className="lgw-explore-cat-body">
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
                      <M3eCallout variant="error" role="alert">
                        {catError}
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
                      </M3eCallout>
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
              </div>
            </M3eCard>

              {/* 书籍列表区域 */}
              {activeCatId && (
                <div className="m3-explore-books-wrap m3-stack">
                  <div className="m3-between m3-wrap m3-gap-2">
                    <div className="m3-row-wrap">
                      <span className="lgw-entity-name">{activeCategoryTitle || '发现结果'}</span>
                      <StatusPill tone="primary">{books.length} 本</StatusPill>
                    </div>
                    <div className="m3-row m3-gap-1-5">
                      <M3eButton
                        variant="outlined"
                        size="small"
                        type="button"
                        disabled={booksLoading}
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
                        size="small"
                        type="button"
                        disabled={booksLoading}
                        onClick={e => {
                          if (e.defaultPrevented || booksLoading) return
                          void loadBooks(activeSource.id, activeCatId, 1, false)
                        }}
                      >
                        <span slot="icon" className="m3-slot-icon">
                          {<M3eIcon variant="rounded" name="refresh" />}
                        </span>
                        刷新
                      </M3eButton>
                    </div>
                  </div>

                  {booksError && books.length === 0 && (
                    <M3eCallout variant="error" role="alert">
                      {booksError}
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
                    </M3eCallout>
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
                      <LgwEmptyState icon="menu_book" title="当前分类暂无书籍" description="可以尝试切换上方分类或点击刷新重试。" />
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
                              className="lgw-entity-card m3-explore-book-card"
                              style={{ cursor: 'pointer' }}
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
                              <div className="lgw-entity-header">
                                <div className="lgw-entity-title-row" style={{ alignItems: 'flex-start' }}>
                                  <div className="legado-cover-frame lgw-list-cover">
                                    <BookCover coverUrl={book.coverUrl} name={cleanName} />
                                    <ShelfKindTag bookKind={book.bookKind} />
                                  </div>
                                  <div className="lgw-entity-names" style={{ gap: 4 }}>
                                    <span className="lgw-entity-name">{cleanName}</span>
                                    <span className="lgw-entity-sub m3-truncate">{author || '未知作者'}</span>
                                  </div>
                                </div>
                                {inShelf ? (
                                  <StatusPill tone="on">在架</StatusPill>
                                ) : otherInShelf ? (
                                  <StatusPill tone="off">他源在架</StatusPill>
                                ) : null}
                              </div>
                              <div className="lgw-entity-body">
                                {(book.kind || book.wordCount) ? (
                                  <M3eChipSet>
                                    {book.kind ? <M3eChip variant="elevated">{book.kind}</M3eChip> : null}
                                    {book.wordCount ? <M3eChip>{book.wordCount}</M3eChip> : null}
                                  </M3eChipSet>
                                ) : null}
                                {book.lastChapter ? (
                                  <span className="lgw-entity-sub m3-truncate" title={book.lastChapter}>{book.lastChapter}</span>
                                ) : null}
                                {book.intro ? <p className="lgw-entity-desc">{book.intro}</p> : null}
                              </div>
                              <div className="lgw-entity-actions" onClick={e => e.stopPropagation()}>
                                <div className="lgw-action-row">
                                  <M3eButton variant="tonal" size="small" type="button" onClick={() => setDetailBook(book)}>
                                    查看详情
                                  </M3eButton>
                                </div>
                                <div className="lgw-action-end">
                                  <M3eIcon variant="rounded" name="chevron_right" className="lgw-kpi-cue" />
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
                          <M3eCallout variant="error" role="alert">
                            {booksError}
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
                          </M3eCallout>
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
          </div>
        </div>
      )}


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
