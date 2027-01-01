import { M3eAvatar } from '@m3e/react/avatar'
import { M3eCallout } from '@m3e/react/callout'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eIcon } from '@m3e/react/icon'
import { M3eCard } from '@m3e/react/card'
import { M3eChip, M3eChipSet, M3eFilterChip } from '@m3e/react/chips'
import { M3eOption } from '@m3e/react/option'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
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
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { replaceHistoryUrl } from '../../appHistory'
import '../../icons'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { RssDebugModal } from './RssDebugModal'
import { RssHistoryModal, type RssHistoryChange } from './RssHistoryModal'
import { RssReaderModal } from './RssReaderModal'
import { RssStarsModal } from './RssStarsModal'
import { GroupMenuButton, LgwEmptyState, ShapeIcon, StatusPill } from '../../ui/EntityPrimitives'

type Props = {
  onManageRssSources: (sourceId?: string) => void
}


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

function RssSourceAvatar({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false)
  const valid = safeHttpUrl(src)
  return (
    <M3eAvatar className="m3-rss-avatar" aria-hidden="true">
      {valid && !failed ? (
        <img src={valid} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      ) : (
        <M3eIcon variant="rounded" name="rss_feed" />
      )}
    </M3eAvatar>
  )
}

export default function RssPage({ onManageRssSources }: Props) {
  const [sources, setSources] = useState<RssSourceSummary[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [activeSourceId, setActiveSourceId] = useState<string | null>(readInitialSourceId)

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
      setActiveSourceId(prev => (prev && list.some(s => s.id === prev) ? prev : null))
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
    if (source.id !== activeSourceIdRef.current) {
      setLoginOpen(false)
      setDebugOpen(false)
      setReadingIndex(null)
    }
    setActiveSourceId(source.id)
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
      {!activeSource ? (
        <div className="m3-stack" style={{ gap: 24 }}>
          <div className="lgw-view-toolbar">
            <div className="lgw-view-toolbar-left">
              <M3eSearchBar
                className="lgw-search-bar lgw-search-wide"
                clearable
                clearLabel="清空"
                onClear={() => setQuery('')}
              >
                <M3eIcon slot="leading" variant="rounded" name="search" />
                <input
                  slot="input"
                  type="text"
                  aria-label="搜索已启用订阅源"
                  placeholder="搜索订阅源名称、URL 或分组…"
                  value={query}
                  autoComplete="off"
                  onChange={event => setQuery(event.currentTarget.value)}
                />
              </M3eSearchBar>

              <GroupMenuButton
                options={[
                  ...allGroups.map(g => ({
                    value: g,
                    label: g,
                    count: sources.filter(src => splitSourceGroups(src.group).some(tok => tok.toLowerCase() === g.toLowerCase())).length,
                  })),
                  ...(ungroupedCount > 0 ? [{ value: UNGROUPED_SOURCE_GROUP, label: UNGROUPED_SOURCE_GROUP, count: ungroupedCount }] : []),
                ]}
                totalCount={sources.length}
                selected={groupFilter}
                onSelect={setGroupFilter}
              />
            </div>

            <div className="lgw-view-toolbar-actions">
              <M3eButton variant="tonal" type="button" onClick={() => setStarsOpen(true)}>
                <M3eIcon slot="icon" variant="rounded" name="star" />
                收藏夹
              </M3eButton>
              <M3eButton variant="tonal" type="button" onClick={() => setHistoryOpen(true)}>
                <M3eIcon slot="icon" variant="rounded" name="history" />
                阅读历史
              </M3eButton>
              <M3eButton variant="filled" type="button" onClick={() => onManageRssSources()}>
                <M3eIcon slot="icon" variant="rounded" name="settings" />
                管理订阅源
              </M3eButton>
            </div>
          </div>

          {sourcesLoading ? (
            <div className="lgw-empty-state" role="status">
              <M3eLoadingIndicator />
              <p>正在加载已启用订阅源…</p>
            </div>
          ) : sources.length === 0 ? (
            <LgwEmptyState
              icon="rss_feed"
              shape="soft-burst"
              title="暂无已启用订阅源"
              description="在订阅源管理中启用或导入 RSS 与规则订阅源后，即可在此浏览文章。"
              action={
                <M3eButton variant="filled" onClick={() => onManageRssSources()}>
                  <M3eIcon slot="icon" variant="rounded" name="settings" />
                  管理订阅源
                </M3eButton>
              }
            />
          ) : filteredSources.length === 0 ? (
            <LgwEmptyState
              icon="search"
              shape="4-leaf-clover"
              title="没有匹配的订阅源"
              description="尝试清空搜索关键词或切换分组。"
              action={
                <M3eButton variant="tonal" onClick={() => { setQuery(''); setGroupFilter('') }}>
                  重置筛选
                </M3eButton>
              }
            />
          ) : (
            <div className="lgw-card-grid">
              {filteredSources.map(source => (
                <M3eCard
                  key={source.id}
                  variant="outlined"
                  className="lgw-entity-card"
                  style={{ cursor: 'pointer' }}
                  onClick={e => {
                    if (isInteractiveCardTarget(e)) return
                    selectSource(source)
                  }}
                >
                  <div className="lgw-entity-header">
                    <div className="lgw-entity-title-row">
                      <ShapeIcon
                        icon={source.singleUrl ? 'open_in_new' : 'rss_feed'}
                        shape={source.singleUrl ? 'pill' : '4-leaf-clover'}
                        tone={source.singleUrl ? 'secondary' : 'primary'}
                      />
                      <div className="lgw-entity-names">
                        <span className="lgw-entity-name">{source.sourceName}</span>
                        <span className="lgw-entity-sub lgw-mono" title={source.sourceUrl}>{source.sourceUrl}</span>
                      </div>
                    </div>
                    {source.singleUrl ? <StatusPill tone="secondary">单源</StatusPill> : null}
                  </div>

                  <div className="lgw-entity-body">
                    <M3eChipSet>
                      <M3eChip variant="elevated">
                        <M3eIcon slot="icon" variant="rounded" name="folder" />
                        {source.group || '未分组'}
                      </M3eChip>
                      {source.hasSearch ? <M3eChip>支持搜索</M3eChip> : null}
                      {source.hasLogin ? <M3eChip>需登录</M3eChip> : null}
                    </M3eChipSet>
                  </div>

                  <div className="lgw-entity-actions" onClick={e => e.stopPropagation()}>
                    <div className="lgw-action-row">
                      <M3eButton variant="tonal" type="button" onClick={() => selectSource(source)}>
                        <M3eIcon slot="icon" variant="rounded" name="menu_book" />
                        阅读订阅
                      </M3eButton>
                    </div>
                    <div className="lgw-action-end">
                      <M3eIconButton aria-label={`管理 ${source.sourceName}`} onClick={() => onManageRssSources(source.id)}>
                        <M3eIcon variant="rounded" name="edit" />
                      </M3eIconButton>
                    </div>
                  </div>
                </M3eCard>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="m3-stack" style={{ gap: 20 }}>
          <div className="lgw-drill-bar">
            <div className="lgw-drill-back">
              <M3eButton
                variant="text"
                type="button"
                onClick={() => {
                  setActiveSourceId(null)
                  setLoginOpen(false)
                  setDebugOpen(false)
                  setReadingIndex(null)
                  try {
                    const url = new URL(window.location.href)
                    url.searchParams.delete('source')
                    replaceHistoryUrl(`${url.pathname}${url.search}`)
                  } catch {}
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="arrow_back" />
                全部订阅源
              </M3eButton>
            </div>
            <div className="lgw-filter-chip-strip" style={{ flex: '1 1 260px', justifyContent: 'flex-end' }}>
              {filteredSources.slice(0, 4).map(s => (
                <M3eFilterChip
                  key={s.id}
                  selected={s.id === activeSource.id}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={() => selectSource(s)}
                >
                  {s.sourceName}
                </M3eFilterChip>
              ))}
            </div>
          </div>

          <section className="m3-explore-content-pane m3-stack" style={{ gap: 16, minWidth: 0 }}>
<M3eCard variant="outlined" className="lgw-entity-card">
                <div className="lgw-entity-header" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
                  <div className="m3-stack m3-gap-2-5">
                    <div className="m3-between m3-wrap m3-gap-2-5">
                      <div className="m3-row m3-explore-heading">
                        <RssSourceAvatar src={activeSource.sourceIcon} />
                        <div className="m3-stack m3-flex-1 m3-gap-0-5">
                          <div className="m3-row m3-wrap m3-gap-1-5">
                            <span className="lgw-entity-name">{activeSource.sourceName}</span>
                            {activeSource.group && <StatusPill tone="secondary">{activeSource.group}</StatusPill>}
                            {activeSource.singleUrl && <StatusPill tone="primary">单源</StatusPill>}
                          </div>
                          <span className="m3-body-xs m3-muted m3-mono m3-truncate">
                            {activeSource.sourceUrl}
                          </span>
                        </div>
                      </div>

                      <div className="m3-row m3-wrap m3-gap-1-5">
                        {!sortsResp?.singleUrl && (
                          <M3eDropdown floatLabel="always"
                            label="排版"
                            value={String(articleStyle)}
                            aria-label="文章排版样式"
                            hideSubscript="always"
                            className="lgw-toolbar-select"
                            style={{ width: 172 }}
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
                          <M3eButton variant="tonal" type="button" onClick={() => setLoginOpen(true)}>
                            <M3eIcon slot="icon" variant="rounded" name="key" />
                            登录
                          </M3eButton>
                        )}
                        <M3eButton variant="tonal" type="button" onClick={() => setDebugOpen(true)}>
                          <M3eIcon slot="icon" variant="rounded" name="bug_report" />
                          调试
                        </M3eButton>
                        <M3eIconButton
                          variant="standard"
                          disabled={sortsLoading || articlesLoading}
                          title="刷新当前订阅"
                          aria-label="刷新当前订阅"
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
                          <M3eIcon variant="rounded" name="refresh" />
                        </M3eIconButton>
                        <M3eIconButton
                          variant="standard"
                          title="编辑订阅源规则"
                          aria-label="编辑订阅源规则"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            onManageRssSources(activeSource.id)
                          }}
                        >
                          <M3eIcon variant="rounded" name="edit" />
                        </M3eIconButton>
                      </div>
                    </div>

                    {/* 分类标签栏 */}
                    {!sortsResp?.singleUrl && (sortsResp?.sorts.length ?? 0) > 1 && (
                      <M3eChipSet aria-label="订阅源分类">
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
                    </M3eChipSet>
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
                            {<M3eIcon variant="rounded" name="search" />}
                          </span>
                          搜索
                        </M3eButton>
                      </div>
                    )}
                  </div>
                </div>
              </M3eCard>

{sortsError && (
                <M3eCallout variant="error" role="alert">
                  <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
                  {sortsError}
                </M3eCallout>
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
                >
                  <div className="lgw-entity-body">
                    <div className="m3-stack">
                      <div className="m3-row m3-wrap m3-gap-2">
                        <StatusPill tone="primary">单源模式 (singleUrl)</StatusPill>
                        <span className="m3-body-sm m3-muted">该订阅源直接指向单一网页地址</span>
                      </div>
                      <div className="m3-body-sm m3-mono" style={{ wordBreak: 'break-all' }}>
                        {sortsResp.resolvedUrl || activeSource.sourceUrl}
                      </div>
                      <div className="m3-row-wrap">
                        {singleTargetUrl && (
                          <M3eButton
                            variant="filled"
                            type="button"
                            onClick={() => window.open(singleTargetUrl, '_blank', 'noopener,noreferrer')}
                          >
                            <M3eIcon slot="icon" variant="rounded" name="open_in_new" />
                            打开目标页面
                          </M3eButton>
                        )}
                        <M3eButton
                          variant="tonal"
                          type="button"
                          onClick={() => void loadSortsAndArticles(activeSource.id, true)}
                        >
                          <M3eIcon slot="icon" variant="rounded" name="refresh" />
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
                <M3eCallout variant="error" role="alert">
                  <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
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
                </M3eCallout>
              ) : articles.length === 0 ? (
                <LgwEmptyState
                  icon="rss_feed"
                  shape="flower"
                  title="当前分类暂无文章"
                  description="可点击右上角刷新按钮重新抓取，或打开“调试”排查订阅源规则。"
                  action={
                    activeSort ? (
                      <M3eButton
                        variant="tonal"
                        type="button"
                        onClick={() => void fetchArticles(activeSource.id, activeSort, { refresh: true })}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="refresh" />
                        立即刷新
                      </M3eButton>
                    ) : undefined
                  }
                />
              ) : (
                <div className="m3-stack">
                  {capped && (
                    <M3eCallout variant="primary" role="status">
                      该分类已达本地缓存上限，展示最近抓取的文章列表。
                    </M3eCallout>
                  )}

                  <div className={`m3-rss-articles m3-rss-style-${articleStyle}`}>
                    {articles.map((article, idx) => {
                      const imgSrc = article.imageProxyUrl || safeHttpUrl(article.image) || ''
                      const showImage = articleStyle !== 3 && Boolean(imgSrc)
                      return (
                        <M3eCard
                          key={article.id}
                          variant="outlined"
                          className={`lgw-entity-card m3-rss-article-card${article.read ? ' m3-rss-article-read' : ''}`}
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
                            setReadingIndex(idx)
                          }}
                        >
                          <div>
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
                                {article.sort && <M3eChip>{article.sort}</M3eChip>}
                                {article.pubDate && <span>{article.pubDate}</span>}
                                {article.read && <StatusPill tone="secondary">已读</StatusPill>}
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
                        variant="tonal"
                        type="button"
                        loading={loadingMore}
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
          </section>
        </div>
      )}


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
