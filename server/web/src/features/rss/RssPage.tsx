import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import {
  api,
  type RssArticleSummary,
  type RssSortItem,
  type RssSortsResponse,
  type RssSourceSummary,
  splitSourceGroups,
  UNGROUPED_SOURCE_GROUP,
} from '../../api'
import { M3eDropdown, type M3eDropdownElement } from '../../Dropdown'
import { replaceHistoryUrl } from '../../appHistory'
import { decodeDropdownValue, encodeDropdownValue } from '../../dropdownValue'
import { Icon } from '../../icons'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { RssDebugModal } from './RssDebugModal'
import { RssHistoryModal, type RssHistoryChange } from './RssHistoryModal'
import { RssReaderModal } from './RssReaderModal'
import { RssStarsModal } from './RssStarsModal'

type Props = {
  onManageRssSources: (sourceId?: string) => void
}

type MobileStep = 'sources' | 'articles'

const ARTICLE_STYLE_OPTIONS = [
  { value: '0', label: '样式 0 · 紧凑左图' },
  { value: '1', label: '样式 1 · 大图横幅' },
  { value: '2', label: '样式 2 · 双列瀑布' },
  { value: '3', label: '样式 3 · 纯文列表' },
  { value: '4', label: '样式 4 · 右侧缩略图' },
]

function readInitialSourceId(): string | null {
  try {
    return new URLSearchParams(window.location.search).get('source')
  } catch {
    return null
  }
}

function safeHttpUrl(url?: string | null): string | null {
  const trimmed = url?.trim() ?? ''
  if (!trimmed) return null
  return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

function RssSourceAvatar({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false)
  const valid = safeHttpUrl(src)
  if (!valid || failed) {
    return (
      <span className="m3-rss-avatar-fallback" aria-hidden="true">
        <Icon name="rss" size={16} />
      </span>
    )
  }
  return (
    <img
      src={valid}
      alt=""
      className="m3-rss-avatar"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  )
}

export default function RssPage({ onManageRssSources }: Props) {
  const [sources, setSources] = useState<RssSourceSummary[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [activeSourceId, setActiveSourceId] = useState<string | null>(readInitialSourceId)
  const [listCollapsed, setListCollapsed] = useState(false)
  const [mobileStep, setMobileStep] = useState<MobileStep>(() => (readInitialSourceId() ? 'articles' : 'sources'))

  const [sortsLoading, setSortsLoading] = useState(false)
  const [sortsError, setSortsError] = useState('')
  const [sortsResp, setSortsResp] = useState<RssSortsResponse | null>(null)
  const [activeSort, setActiveSort] = useState<RssSortItem | null>(null)

  const [articlesLoading, setArticlesLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [articlesError, setArticlesError] = useState('')
  const [articles, setArticles] = useState<RssArticleSummary[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [capped, setCapped] = useState(false)
  const [searchKey, setSearchKey] = useState('')

  const [readingIndex, setReadingIndex] = useState<number | null>(null)
  const [starsOpen, setStarsOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)

  const activeSourceIdRef = useRef<string | null>(activeSourceId)
  activeSourceIdRef.current = activeSourceId
  const activeSortNameRef = useRef<string>('')
  activeSortNameRef.current = activeSort?.name ?? ''
  const sortsReqSeqRef = useRef(0)
  const articlesReqSeqRef = useRef(0)

  const loadSources = useCallback(async () => {
    setSourcesLoading(true)
    try {
      const list = await api.rssSources({ enabled: true })
      setSources(list)
      setActiveSourceId(prev => {
        if (prev && list.some(s => s.id === prev)) return prev
        return list[0]?.id ?? null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载订阅源列表失败')
    } finally {
      setSourcesLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSources()
  }, [loadSources])

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of sources) {
      for (const token of splitSourceGroups(s.group)) {
        set.add(token)
      }
    }
    return Array.from(set).sort()
  }, [sources])

  const ungroupedCount = useMemo(
    () => sources.filter(s => splitSourceGroups(s.group).length === 0).length,
    [sources],
  )

  const filteredSources = useMemo(() => {
    const q = query.trim().toLowerCase()
    return sources.filter(source => {
      if (groupFilter === UNGROUPED_SOURCE_GROUP) {
        if (splitSourceGroups(source.group).length > 0) return false
      } else if (groupFilter) {
        const tokens = splitSourceGroups(source.group)
        if (!tokens.some(token => token.toLowerCase() === groupFilter.toLowerCase())) return false
      }
      if (!q) return true
      return (
        source.sourceName.toLowerCase().includes(q)
        || source.sourceUrl.toLowerCase().includes(q)
        || (source.group ?? '').toLowerCase().includes(q)
      )
    })
  }, [groupFilter, query, sources])

  const activeSource = useMemo(
    () => sources.find(s => s.id === activeSourceId) ?? null,
    [activeSourceId, sources],
  )

  const fetchArticles = useCallback(async (
    sourceId: string,
    sort: RssSortItem,
    opts?: { refresh?: boolean; key?: string },
  ) => {
    const seq = ++articlesReqSeqRef.current
    setArticlesLoading(true)
    setLoadingMore(false)
    setArticlesError('')
    setCursor(null)
    setHasMore(false)
    setCapped(false)
    try {
      let resp = opts?.refresh || opts?.key
        ? await api.refreshRssArticles(sourceId, {
            sortName: sort.name,
            sortUrl: sort.url,
            searchKey: opts?.key ?? null,
          })
        : await api.rssArticles(sourceId, sort.name)

      if (seq !== articlesReqSeqRef.current || activeSourceIdRef.current !== sourceId) return

      // 首次打开尚未缓存该分类时自动抓取第一页
      if (!opts?.refresh && !opts?.key && resp.articles.length === 0 && sort.url) {
        resp = await api.refreshRssArticles(sourceId, {
          sortName: sort.name,
          sortUrl: sort.url,
          searchKey: null,
        })
        if (seq !== articlesReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      }

      setArticles(resp.articles)
      setCursor(resp.cursor ?? null)
      setHasMore(resp.hasMore)
      setCapped(resp.capped)
      setReadingIndex(null)
    } catch (err) {
      if (seq !== articlesReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      setArticlesError(err instanceof Error ? err.message : '加载订阅列表失败')
    } finally {
      if (seq === articlesReqSeqRef.current && activeSourceIdRef.current === sourceId) {
        setArticlesLoading(false)
      }
    }
  }, [])

  const loadSortsAndArticles = useCallback(async (sourceId: string, forceRefreshSorts = false) => {
    const seq = ++sortsReqSeqRef.current
    setSortsLoading(true)
    setSortsError('')
    setSortsResp(null)
    setActiveSort(null)
    articlesReqSeqRef.current += 1
    setArticlesLoading(false)
    setLoadingMore(false)
    setArticles([])
    setCursor(null)
    setHasMore(false)
    setCapped(false)
    setArticlesError('')
    setSearchKey('')

    try {
      const resp = await api.rssSorts(sourceId, forceRefreshSorts)
      if (seq !== sortsReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      setSortsResp(resp)
      if (!resp.singleUrl) {
        const firstSort = resp.sorts[0] ?? { name: '默认', url: activeSource?.sourceUrl ?? '' }
        setActiveSort(firstSort)
        void fetchArticles(sourceId, firstSort, { refresh: forceRefreshSorts })
      }
    } catch (err) {
      if (seq !== sortsReqSeqRef.current || activeSourceIdRef.current !== sourceId) return
      setSortsError(err instanceof Error ? err.message : '解析分类失败')
    } finally {
      if (seq === sortsReqSeqRef.current && activeSourceIdRef.current === sourceId) {
        setSortsLoading(false)
      }
    }
  }, [activeSource?.sourceUrl, fetchArticles])

  useEffect(() => {
    if (!activeSourceId) return
    void loadSortsAndArticles(activeSourceId, false)
  }, [activeSourceId, loadSortsAndArticles])

  const selectSource = (source: RssSourceSummary) => {
    setActiveSourceId(source.id)
    setMobileStep('articles')
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('source', source.id)
      replaceHistoryUrl(`${url.pathname}${url.search}`)
    } catch {
      // ignore history errors
    }
  }

  const handleSelectSort = (sort: RssSortItem) => {
    if (!activeSource) return
    setActiveSort(sort)
    setSearchKey('')
    void fetchArticles(activeSource.id, sort)
  }

  const handleLoadMore = async () => {
    if (!activeSource || !cursor || loadingMore) return
    const seq = ++articlesReqSeqRef.current
    const srcId = activeSource.id
    setLoadingMore(true)
    try {
      const resp = await api.loadMoreRssArticles(srcId, cursor)
      if (seq !== articlesReqSeqRef.current || activeSourceIdRef.current !== srcId) return
      setArticles(prev => {
        const seen = new Set(prev.map(item => item.id))
        const appended = resp.articles.filter(item => !seen.has(item.id))
        return [...prev, ...appended]
      })
      setCursor(resp.cursor ?? null)
      setHasMore(resp.hasMore)
      setCapped(resp.capped)
    } catch (err) {
      if (seq !== articlesReqSeqRef.current) return
      toast.error(err instanceof Error ? err.message : '加载下一页失败')
    } finally {
      if (seq === articlesReqSeqRef.current) setLoadingMore(false)
    }
  }

  const handleChangeArticleStyle = async (nextStyle: number) => {
    if (!activeSource) return
    const prevStyle = activeSource.articleStyle
    setSources(prev => prev.map(s => (s.id === activeSource.id ? { ...s, articleStyle: nextStyle } : s)))
    try {
      await api.patchRssSource(activeSource.id, { articleStyle: nextStyle })
    } catch (err) {
      setSources(prev => prev.map(s => (s.id === activeSource.id ? { ...s, articleStyle: prevStyle } : s)))
      toast.error(err instanceof Error ? err.message : '保存样式偏好失败')
    }
  }

  const markArticleReadInState = useCallback((articleId: string) => {
    setArticles(prev => prev.map(item => (item.id === articleId ? { ...item, read: true } : item)))
  }, [])

  const syncReadStateAfterHistoryChange = useCallback((change: RssHistoryChange) => {
    setArticles(prev => prev.map(item => {
      if (change.type === 'cleared') {
        return item.read ? { ...item, read: false } : item
      }
      return item.link === change.record && item.read ? { ...item, read: false } : item
    }))
  }, [])

  const articleStyle = activeSource?.articleStyle ?? 0
  const readingArticle = readingIndex !== null ? articles[readingIndex] ?? null : null
  const singleTargetUrl = safeHttpUrl(sortsResp?.resolvedUrl || activeSource?.sourceUrl)

  return (
    <div className="m3-page m3-stack m3-gap-3-5">
      <div
        className="m3-explore-layout"
        data-mobile-step={mobileStep}
        data-list-collapsed={listCollapsed ? 'true' : 'false'}
      >
        {/* 左侧已启用订阅源栏 */}
        <aside className="m3-explore-sources-pane m3-stack m3-gap-2-5">
          <div className="m3-between m3-wrap m3-gap-2">
            <div className="m3-row">
              <Icon name="rss" size={18} />
              <span className="m3-title-md m3-desktop-title">订阅</span>
              <span className="m3-tag m3-tag-tonal m3-tag-primary">
                <span className="m3-tag-label">{sources.length}</span>
              </span>
            </div>
            <div className="m3-row m3-gap-0-5">
              <M3eIconButton
                variant="standard"
                size="extra-small"
                title="收藏夹"
                aria-label="收藏夹"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setStarsOpen(true)
                }}
              >
                <Icon name="star" size={17} />
              </M3eIconButton>
              <M3eIconButton
                variant="standard"
                size="extra-small"
                title="阅读历史"
                aria-label="阅读历史"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setHistoryOpen(true)
                }}
              >
                <Icon name="history" size={17} />
              </M3eIconButton>
              <M3eIconButton
                variant="standard"
                size="extra-small"
                title="管理订阅源"
                aria-label="管理订阅源"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onManageRssSources(activeSource?.id)
                }}
              >
                <Icon name="settings" size={17} />
              </M3eIconButton>
            </div>
          </div>

          <M3eTextField
            type="text"
            value={query}
            placeholder="搜索已启用订阅源…"
            aria-label="搜索已启用订阅源"
            clearable
            hideSubscript="always"
            onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
            className="m3-filter-field"
          >
            <span slot="prefix" className="m3-field-prefix-icon">
              {<Icon name="search" size={16} />}
            </span>
          </M3eTextField>

          <M3eDropdown
            label="分组"
            value={encodeDropdownValue(groupFilter)}
            aria-label="筛选订阅分组"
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
                { value: '', label: `全部分组 (${sources.length})` },
                ...(ungroupedCount > 0
                  ? [
                      {
                        value: UNGROUPED_SOURCE_GROUP,
                        label: `${UNGROUPED_SOURCE_GROUP} (${ungroupedCount})`,
                      },
                    ]
                  : []),
                ...allGroups.map(name => ({ value: name, label: name })),
              ] as Array<{ value: string; label: string; disabled?: boolean }>
            ).map(opt => (
              <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
                {opt.label}
              </M3eOption>
            ))}
          </M3eDropdown>

          <div className="m3-sources-list-scroll m3-stack m3-gap-2">
            {sourcesLoading ? (
              <div className="m3-empty-state" style={{ minHeight: 180 }}>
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
              </div>
            ) : filteredSources.length === 0 ? (
              <M3eCard variant="filled" className="m3-card m3-empty-card">
                <div className="m3-card-body m3-empty-card-body">
                  <div className="m3-empty">
                    <div className="m3-empty-icon">{<Icon name="rss" size={26} />}</div>
                    <div className="m3-empty-title">
                      {
                        <div className="m3-stack m3-gap-1">
                          <span>{sources.length === 0 ? '暂无已启用订阅源' : '没有匹配的订阅源'}</span>
                          <span className="m3-body-xs m3-muted">
                            {sources.length === 0
                              ? '点击右上角设置按钮导入或新建 RSS / 规则订阅源。'
                              : '可尝试清空搜索关键词或切换分组。'}
                          </span>
                        </div>
                      }
                    </div>
                    <div className="m3-empty-action">
                      {sources.length === 0 ? (
                        <M3eButton
                          variant="filled"
                          size="small"
                          type="button"
                          className="m3-btn m3-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            onManageRssSources()
                          }}
                        >
                          去管理订阅源
                        </M3eButton>
                      ) : undefined}
                    </div>
                  </div>
                </div>
              </M3eCard>
            ) : (
              filteredSources.map(source => {
                const active = source.id === activeSourceId
                return (
                  <M3eCard
                    key={source.id}
                    variant="outlined"
                    actionable={true}
                    className={[
                      'm3-card',
                      'm3-card-' + 'outlined',
                      `m3-rss-source-card${active ? ' m3-rss-row-active' : ''}` || '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ '--legado-card-padding': '10px 12px', cursor: 'pointer' } as CSSProperties}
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
                      selectSource(source)
                    }}
                  >
                    <div className="m3-card-body">
                      <div className="m3-between m3-gap-2">
                        <div className="m3-row m3-flex-1 m3-gap-2-5">
                          <RssSourceAvatar src={source.sourceIcon} />
                          <div className="m3-stack m3-flex-1 m3-gap-0-5">
                            <div className="m3-row m3-gap-1-5">
                              <span className="m3-title-sm m3-truncate">{source.sourceName}</span>
                              {source.singleUrl && (
                                <span className="m3-tag m3-tag-tonal m3-tag-primary">
                                  <span className="m3-tag-label">单源</span>
                                </span>
                              )}
                            </div>
                            <span className="m3-body-xs m3-muted m3-truncate">
                              {source.group || '未分组'}
                            </span>
                          </div>
                        </div>
                        <Icon name="chevronRight" size={16} className="m3-muted" />
                      </div>
                    </div>
                  </M3eCard>
                )
              })
            )}
          </div>
        </aside>

        {/* 右侧文章流 */}
        <section className="m3-explore-content-pane m3-stack" style={{ gap: 12, minWidth: 0 }}>
          {!activeSource ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card m3-sources-empty">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="rss" size={32} />}</div>
                  <div className="m3-empty-title">
                    {
                      <div className="m3-stack m3-gap-1">
                        <span>选择一个订阅源开始阅读</span>
                        <span className="m3-body-xs m3-muted">
                          支持标准 RSS / Atom 订阅与 Legado HTML/JS 规则订阅源，支持收藏夹与阅读历史同步。
                        </span>
                      </div>
                    }
                  </div>
                  <div className="m3-empty-action">
                    {
                      <div className="m3-row m3-wrap">
                        <M3eButton
                          variant="tonal"
                          size="small"
                          type="button"
                          className="m3-btn m3-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setStarsOpen(true)
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="star" size={15} />}
                          </span>
                          打开收藏夹
                        </M3eButton>
                        <M3eButton
                          variant="outlined"
                          size="small"
                          type="button"
                          className="m3-btn m3-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            onManageRssSources()
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="settings" size={15} />}
                          </span>
                          管理订阅源
                        </M3eButton>
                      </div>
                    }
                  </div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <>
              <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-explore-header-card">
                <div className="m3-card-body">
                  <div className="m3-stack m3-gap-2-5">
                    <div className="m3-between m3-wrap m3-gap-2-5">
                      <div className="m3-row m3-explore-heading">
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          aria-label="返回订阅源列表"
                          className="m3-icon-btn m3-icon-btn-sm m3-mobile-only"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setMobileStep('sources')
                          }}
                        >
                          <Icon name="arrowLeft" size={18} />
                        </M3eIconButton>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          title={listCollapsed ? '展开订阅源栏' : '收起订阅源栏'}
                          aria-label={listCollapsed ? '展开订阅源栏' : '收起订阅源栏'}
                          className="m3-icon-btn m3-icon-btn-sm m3-desktop-only"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setListCollapsed(prev => !prev)
                          }}
                        >
                          <Icon name="panelLeft" size={17} />
                        </M3eIconButton>
                        <RssSourceAvatar src={activeSource.sourceIcon} />
                        <div className="m3-stack m3-flex-1 m3-gap-0-5">
                          <div className="m3-row m3-wrap m3-gap-1-5">
                            <span className="m3-title-md m3-truncate">{activeSource.sourceName}</span>
                            {activeSource.group && (
                              <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                                <span className="m3-tag-label">{activeSource.group}</span>
                              </span>
                            )}
                            {activeSource.singleUrl && (
                              <span className="m3-tag m3-tag-tonal m3-tag-primary">
                                <span className="m3-tag-label">单源</span>
                              </span>
                            )}
                          </div>
                          <span className="m3-body-xs m3-muted m3-mono m3-truncate">
                            {activeSource.sourceUrl}
                          </span>
                        </div>
                      </div>

                      <div className="m3-row m3-wrap m3-gap-1-5">
                        {!sortsResp?.singleUrl && (
                          <M3eDropdown
                            label="排版"
                            value={String(articleStyle)}
                            aria-label="文章排版样式"
                            hideSubscript="always"
                            className="m3-filter-field"
                            style={{ width: 162 }}
                            onChange={e => {
                              const value = (e.currentTarget as M3eDropdownElement).value
                              const nextValue = typeof value === 'string' ? value : ''
                              if (nextValue !== String(articleStyle)) {
                                void handleChangeArticleStyle(Number(nextValue) || 0)
                              }
                            }}
                          >
                            {(
                              ARTICLE_STYLE_OPTIONS as Array<{
                                value: string
                                label: string
                                disabled?: boolean
                              }>
                            ).map(opt => (
                              <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                                {opt.label}
                              </M3eOption>
                            ))}
                          </M3eDropdown>
                        )}
                        {activeSource.hasLogin && (
                          <M3eButton
                            variant="outlined"
                            size="extra-small"
                            type="button"
                            data-tone="neutral"
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              setLoginOpen(true)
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
                          data-tone="neutral"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setDebugOpen(true)
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="bug" size={14} />}
                          </span>
                          调试
                        </M3eButton>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          disabled={sortsLoading || articlesLoading}
                          title="刷新当前订阅"
                          aria-label="刷新当前订阅"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented || sortsLoading || articlesLoading) return
                            if (sortsResp?.singleUrl) {
                              void loadSortsAndArticles(activeSource.id, true)
                            } else if (activeSort) {
                              void fetchArticles(activeSource.id, activeSort, {
                                refresh: true,
                                key: searchKey.trim() || undefined,
                              })
                            } else {
                              void loadSortsAndArticles(activeSource.id, true)
                            }
                          }}
                        >
                          <Icon name="refresh" size={17} />
                        </M3eIconButton>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          title="编辑订阅源规则"
                          aria-label="编辑订阅源规则"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            onManageRssSources(activeSource.id)
                          }}
                        >
                          <Icon name="edit" size={16} />
                        </M3eIconButton>
                      </div>
                    </div>

                    {/* 分类标签栏 */}
                    {!sortsResp?.singleUrl && (sortsResp?.sorts.length ?? 0) > 1 && (
                      <div role="group" className="m3-chip-set-inline" aria-label="订阅源分类">
                        {(sortsResp?.sorts ?? [])
                          .map(sort => ({
                            key: `${sort.name}::${sort.url}`,
                            label: sort.name,
                            selected: activeSort?.name === sort.name && activeSort?.url === sort.url,
                            onClick: () => handleSelectSort(sort),
                          }))
                          .map(item => (
                            <M3eFilterChip
                              key={item.key}
                              selected={item.selected}
                              onBeforeInput={event => event.preventDefault()}
                              onClick={item.onClick}
                            >
                              {item.label}
                            </M3eFilterChip>
                          ))}
                      </div>
                    )}

                    {/* 源内搜索 */}
                    {!sortsResp?.singleUrl && activeSource.hasSearch && activeSort && (
                      <div className="m3-row">
                        <M3eTextField
                          type="text"
                          value={searchKey}
                          placeholder="在该订阅源内搜索…"
                          aria-label="在该订阅源内搜索"
                          clearable
                          hideSubscript="always"
                          onInput={event =>
                            setSearchKey?.((event.currentTarget as M3eTextFieldElement).value)
                          }
                          onKeyDown={e => {
                            if (e.defaultPrevented) return
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void fetchArticles(activeSource.id, activeSort, {
                                refresh: true,
                                key: searchKey.trim() || undefined,
                              })
                            }
                          }}
                          className="m3-filter-field m3-flex-1"
                        ></M3eTextField>
                        <M3eButton
                          variant="tonal"
                          size="small"
                          type="button"
                          className="m3-btn m3-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            void fetchArticles(activeSource.id, activeSort, {
                              refresh: true,
                              key: searchKey.trim() || undefined,
                            })
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="search" size={15} />}
                          </span>
                          搜索
                        </M3eButton>
                      </div>
                    )}
                  </div>
                </div>
              </M3eCard>

              {sortsError && (
                <div className="m3-card m3-alert-card m3-alert-error">
                  <div role="alert" className="m3-alert">
                    <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                    <div className="m3-alert-body">
                      <div className="m3-alert-content">{sortsError}</div>
                    </div>
                  </div>
                </div>
              )}

              {sortsLoading ? (
                <div className="m3-empty-state" style={{ minHeight: 220 }}>
                  <div className="m3-row m3-gap-2-5">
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
                    <span className="m3-body-sm m3-muted">正在解析订阅源分类…</span>
                  </div>
                </div>
              ) : sortsResp?.singleUrl ? (
                <M3eCard
                  variant="outlined"
                  className="m3-card m3-card-outlined"
                  style={{ '--legado-card-padding': '20px' } as CSSProperties}
                >
                  <div className="m3-card-body">
                    <div className="m3-stack">
                      <div className="m3-row">
                        <span className="m3-tag m3-tag-tonal m3-tag-primary">
                          <span className="m3-tag-label">单源模式 (singleUrl)</span>
                        </span>
                        <span className="m3-body-sm m3-muted">该订阅源直接指向单一网页地址</span>
                      </div>
                      <div className="m3-body-sm m3-mono" style={{ wordBreak: 'break-all' }}>
                        {sortsResp.resolvedUrl || activeSource.sourceUrl}
                      </div>
                      <div className="m3-row-wrap">
                        {singleTargetUrl && (
                          <M3eButton
                            variant="filled"
                            size="small"
                            type="button"
                            className="m3-btn"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              window.open(singleTargetUrl, '_blank', 'noopener,noreferrer')
                            }}
                          >
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="externalLink" size={15} />}
                            </span>
                            打开目标页面
                          </M3eButton>
                        )}
                        <M3eButton
                          variant="outlined"
                          size="small"
                          type="button"
                          data-tone="neutral"
                          className="m3-btn"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            void loadSortsAndArticles(activeSource.id, true)
                          }}
                        >
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="refresh" size={15} />}
                          </span>
                          重新解析地址
                        </M3eButton>
                      </div>
                    </div>
                  </div>
                </M3eCard>
              ) : articlesLoading ? (
                <div className="m3-empty-state" style={{ minHeight: 240 }}>
                  <div className="m3-row m3-gap-2-5">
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
                    <span className="m3-body-sm m3-muted">正在拉取订阅文章…</span>
                  </div>
                </div>
              ) : articlesError ? (
                <div className="m3-card m3-alert-card m3-alert-error">
                  <div role="alert" className="m3-alert">
                    <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                    <div className="m3-alert-body">
                      <div className="m3-alert-content">
                        <div className="m3-stack m3-gap-2">
                          <span>{articlesError}</span>
                          {activeSort && (
                            <div>
                              <M3eButton
                                variant="tonal"
                                size="extra-small"
                                type="button"
                                className="m3-btn m3-btn-xs"
                                onClick={e => {
                                  if (e.defaultPrevented) return
                                  void fetchArticles(activeSource.id, activeSort, { refresh: true })
                                }}
                              >
                                重试抓取
                              </M3eButton>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              ) : articles.length === 0 ? (
                <M3eCard variant="filled" className="m3-card m3-empty-card">
                  <div className="m3-card-body m3-empty-card-body">
                    <div className="m3-empty">
                      <div className="m3-empty-icon">{<Icon name="rss" size={28} />}</div>
                      <div className="m3-empty-title">
                        {
                          <div className="m3-stack m3-gap-1">
                            <span>当前分类暂无文章</span>
                            <span className="m3-body-xs m3-muted">
                              可点击右上角刷新按钮重新抓取，或打开“调试”排查订阅源规则。
                            </span>
                          </div>
                        }
                      </div>
                      <div className="m3-empty-action">
                        {activeSort ? (
                          <M3eButton
                            variant="tonal"
                            size="small"
                            type="button"
                            className="m3-btn m3-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              void fetchArticles(activeSource.id, activeSort, { refresh: true })
                            }}
                          >
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="refresh" size={15} />}
                            </span>
                            立即刷新
                          </M3eButton>
                        ) : undefined}
                      </div>
                    </div>
                  </div>
                </M3eCard>
              ) : (
                <div className="m3-stack">
                  {capped && (
                    <div className="m3-card m3-alert-card m3-alert-info">
                      <div role="status" className="m3-alert">
                        <div className="m3-alert-body">
                          <div className="m3-alert-content">
                            该分类已达本地缓存上限，展示最近抓取的文章列表。
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className={`m3-rss-articles m3-rss-style-${articleStyle}`}>
                    {articles.map((article, idx) => {
                      const imgSrc = article.imageProxyUrl || safeHttpUrl(article.image) || ''
                      const showImage = articleStyle !== 3 && Boolean(imgSrc)
                      return (
                        <M3eCard
                          key={article.id}
                          variant="outlined"
                          actionable={true}
                          className={[
                            'm3-card',
                            'm3-card-' + 'outlined',
                            `m3-rss-article-card${article.read ? ' m3-rss-article-read' : ''}` || '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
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
                            setReadingIndex(idx)
                          }}
                        >
                          <div className="m3-card-body">
                            {showImage && (
                              <div className="m3-rss-article-thumb-wrap">
                                <img
                                  src={imgSrc}
                                  alt=""
                                  loading="lazy"
                                  referrerPolicy="no-referrer"
                                  className="m3-rss-article-thumb"
                                />
                              </div>
                            )}
                            <div className="m3-rss-article-body">
                              <h3 className="m3-rss-article-title">{article.title}</h3>
                              {article.description && articleStyle !== 2 && (
                                <p className="m3-rss-article-desc">{article.description}</p>
                              )}
                              <div className="m3-rss-article-meta">
                                {article.sort && (
                                  <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                                    <span className="m3-tag-label">{article.sort}</span>
                                  </span>
                                )}
                                {article.pubDate && <span>{article.pubDate}</span>}
                                {article.read && <span className="m3-rss-read-pill">已读</span>}
                              </div>
                            </div>
                          </div>
                        </M3eCard>
                      )
                    })}
                  </div>

                  {hasMore && cursor && (
                    <div className="m3-row" style={{ justifyContent: 'center', paddingTop: 6 }}>
                      <M3eButton
                        variant="outlined"
                        size="small"
                        type="button"
                        loading={loadingMore}
                        data-tone="neutral"
                        className="m3-btn"
                        onClick={e => {
                          if (e.defaultPrevented || loadingMore) return
                          void handleLoadMore()
                        }}
                      >
                        <M3eLoadingIndicator slot="loading-indicator" />
                        加载更多
                      </M3eButton>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {readingArticle && activeSource && (
        <RssReaderModal
          sourceId={activeSource.id}
          articleId={readingArticle.id}
          titleHint={readingArticle.title}
          hasPrev={readingIndex !== null && readingIndex > 0}
          hasNext={readingIndex !== null && readingIndex < articles.length - 1}
          onPrevArticle={() => setReadingIndex(idx => (idx !== null && idx > 0 ? idx - 1 : idx))}
          onNextArticle={() =>
            setReadingIndex(idx => (idx !== null && idx < articles.length - 1 ? idx + 1 : idx))
          }
          onMarkedRead={markArticleReadInState}
          onClose={() => setReadingIndex(null)}
        />
      )}

      {starsOpen && <RssStarsModal onClose={() => setStarsOpen(false)} />}

      {historyOpen && (
        <RssHistoryModal onClose={() => setHistoryOpen(false)} onChanged={syncReadStateAfterHistoryChange} />
      )}

      {loginOpen && activeSource && (
        <SourceLoginModal
          mode="rss"
          sourceId={activeSource.id}
          sourceName={activeSource.sourceName}
          onClose={() => setLoginOpen(false)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {debugOpen && activeSource && (
        <RssDebugModal
          sourceId={activeSource.id}
          sourceName={activeSource.sourceName}
          initialKey={activeSort?.name || ''}
          onClose={() => setDebugOpen(false)}
        />
      )}
    </div>
  )
}
