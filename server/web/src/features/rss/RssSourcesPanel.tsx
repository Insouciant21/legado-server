import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import {
  api,
  type NetworkImportPreview,
  type RssBatchAction,
  type RssSourceDetail,
  type RssSourceSummary,
  type SourceGroupSummary,
  splitSourceGroups,
  UNGROUPED_SOURCE_GROUP,
} from '../../api'
import { confirmDialog, promptDialog } from '../../ConfirmDialog'
import { Icon } from '../../icons'
import { NetworkImportModal } from '../../NetworkImportModal'
import { SourceGroupManagerModal } from '../../SourceGroupManagerModal'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { RssSourceEditor } from './RssSourceEditor'

type Props = {
  selectedId?: string | null
  onSelectId?: (id: string | null) => void
}

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'login'

export default function RssSourcesPanel({ selectedId, onSelectId }: Props) {
  const [sources, setSources] = useState<RssSourceSummary[]>([])
  const [groups, setGroups] = useState<SourceGroupSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [activeId, setActiveId] = useState<string | null>(selectedId ?? null)
  const [activeDetail, setActiveDetail] = useState<RssSourceDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [isCreating, setIsCreating] = useState(false)
  const [editorDirty, setEditorDirty] = useState(false)
  const [listCollapsed, setListCollapsed] = useState(false)
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set())
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busyBatch, setBusyBatch] = useState(false)
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 840px)').matches : true,
  )
  const [showNetworkImport, setShowNetworkImport] = useState(false)
  const [localPreview, setLocalPreview] = useState<NetworkImportPreview | null>(null)
  const [localLabel, setLocalLabel] = useState('')
  const [showGroupManager, setShowGroupManager] = useState(false)
  const [loginSource, setLoginSource] = useState<RssSourceSummary | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const detailReqSeqRef = useRef(0)
  const editorDirtyRef = useRef(false)
  editorDirtyRef.current = editorDirty

  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia('(min-width: 840px)')
    const sync = () => setIsDesktop(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  const loadList = useCallback(async (keepId?: string | null) => {
    setLoading(true)
    try {
      const [list, groupList] = await Promise.all([api.rssSources(), api.rssSourceGroups()])
      setSources(list)
      setGroups(groupList)
      const desired = keepId ?? activeId
      if (desired && list.some(item => item.id === desired)) {
        setActiveId(desired)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载订阅源失败')
    } finally {
      setLoading(false)
    }
  }, [activeId])

  useEffect(() => {
    void loadList(selectedId)
  }, [loadList, selectedId])

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailReqSeqRef.current
    setDetailLoading(true)
    setDetailError('')
    try {
      const detail = await api.rssSource(id)
      if (seq !== detailReqSeqRef.current) return
      setActiveDetail(detail)
    } catch (err) {
      if (seq !== detailReqSeqRef.current) return
      setActiveDetail(null)
      setDetailError(err instanceof Error ? err.message : '读取订阅源详情失败')
    } finally {
      if (seq === detailReqSeqRef.current) setDetailLoading(false)
    }
  }, [])

  useEffect(() => {
    if (isCreating) {
      detailReqSeqRef.current += 1
      setActiveDetail(null)
      setDetailLoading(false)
      setDetailError('')
      return
    }
    if (!activeId) {
      detailReqSeqRef.current += 1
      setActiveDetail(null)
      setDetailLoading(false)
      setDetailError('')
      return
    }
    setActiveDetail(null)
    void loadDetail(activeId)
  }, [activeId, isCreating, loadDetail])

  const ungroupedCount = useMemo(
    () => sources.filter(item => splitSourceGroups(item.group).length === 0).length,
    [sources],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return sources.filter(item => {
      if (statusFilter === 'enabled' && !item.enabled) return false
      if (statusFilter === 'disabled' && item.enabled) return false
      if (statusFilter === 'login' && !item.hasLogin) return false
      if (groupFilter === UNGROUPED_SOURCE_GROUP) {
        if (splitSourceGroups(item.group).length > 0) return false
      } else if (groupFilter) {
        const tokens = splitSourceGroups(item.group)
        if (!tokens.some(token => token.toLowerCase() === groupFilter.toLowerCase())) return false
      }
      if (!q) return true
      return (
        item.sourceName.toLowerCase().includes(q)
        || item.sourceUrl.toLowerCase().includes(q)
        || (item.group ?? '').toLowerCase().includes(q)
      )
    })
  }, [groupFilter, query, sources, statusFilter])

  const selectItem = async (item: RssSourceSummary) => {
    if (item.id === activeId && !isCreating) return
    if (editorDirty) {
      const confirmed = await confirmDialog({
        title: '放弃未保存更改',
        message: '当前编辑尚未保存，确定切换订阅源吗？',
        confirmLabel: '放弃并切换',
        tone: 'danger',
      })
      if (!confirmed) return
    }
    setEditorDirty(false)
    setIsCreating(false)
    setActiveDetail(null)
    setDetailError('')
    setActiveId(item.id)
    onSelectId?.(item.id)
  }

  const handleToggleEnabled = async (item: RssSourceSummary, enabled: boolean) => {
    if (editorDirtyRef.current && activeId === item.id) {
      toast.warning('当前正在编辑该订阅源，请先保存或放弃更改后再切换启停')
      return
    }
    setTogglingIds(prev => new Set(prev).add(item.id))
    try {
      const updated = await api.toggleRssSourceEnabled(item.id, enabled)
      setSources(prev => prev.map(s => (s.id === item.id ? { ...s, enabled: updated.enabled, version: updated.version } : s)))
      if (activeDetail?.id === item.id && !editorDirtyRef.current) {
        setActiveDetail(updated)
      }
      toast.success(`${item.sourceName} 已${enabled ? '启用' : '禁用'}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新状态失败')
    } finally {
      setTogglingIds(prev => {
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
    }
  }

  const handleLocalImport = async (file?: File | null) => {
    if (!file) return
    try {
      const content = await file.text()
      const preview = await api.previewRssLocalJson(content, file.name)
      setLocalLabel(file.name)
      setLocalPreview(preview)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '解析订阅源 JSON 失败')
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const visibleSelectedCount = useMemo(
    () => filtered.reduce((acc, item) => acc + (selectedIds.has(item.id) ? 1 : 0), 0),
    [filtered, selectedIds],
  )
  const hiddenSelectedCount = Math.max(0, selectedIds.size - visibleSelectedCount)

  const handleBatchAction = async (action: RssBatchAction) => {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) {
      toast.info('请先勾选需要操作的订阅源')
      return
    }
    let group: string | undefined
    if (action === 'set_group') {
      const next = await promptDialog({
        title: '设置订阅源分组',
        message: '输入目标分组名称（留空移至未分组）：',
        label: '分组名称',
        defaultValue: groupFilter && groupFilter !== UNGROUPED_SOURCE_GROUP ? groupFilter : '',
        confirmLabel: '确定',
      })
      if (next === null) return
      group = next.trim()
    } else if (action === 'delete') {
      const hiddenNote = hiddenSelectedCount > 0
        ? `\n其中包含 ${hiddenSelectedCount} 个当前筛选结果外已勾选的订阅源。`
        : ''
      const confirmed = await confirmDialog({
        title: '删除订阅源',
        message: `确定删除选中的 ${ids.length} 个订阅源吗？${hiddenNote}`,
        confirmLabel: '删除',
        tone: 'danger',
      })
      if (!confirmed) return
    }
    setBusyBatch(true)
    try {
      const res = await api.batchRssSources({ action, ids, group })
      toast.success(`批量操作完成（影响 ${res.affected} 条）`)
      setSelectedIds(new Set())
      if (action === 'delete' && activeId && ids.includes(activeId)) {
        setActiveId(null)
        setActiveDetail(null)
      }
      await loadList(action === 'delete' ? null : activeId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量操作失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const editorOpen = isCreating || Boolean(activeId)
  const listVisible = isDesktop ? !listCollapsed : !editorOpen
  const showBatchToolbar = isBatchMode && listVisible

  return (
    <div
      className="m3-sources-layout"
      data-editor-open={editorOpen ? 'true' : 'false'}
      data-list-collapsed={listCollapsed ? 'true' : 'false'}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.txt,application/json"
        style={{ display: 'none' }}
        onChange={e => void handleLocalImport(e.target.files?.[0])}
      />

      <section className="m3-sources-list-pane m3-stack">
        <div className="m3-between m3-wrap m3-gap-2">
          <div className="m3-row">
            <span className="m3-title-md">订阅源</span>
            <span className="m3-tag m3-tag-tonal m3-tag-primary">
              <span className="m3-tag-label">{sources.length}</span>
            </span>
          </div>
          <div className="m3-row m3-wrap m3-gap-1-5">
            <M3eButton
              variant="filled"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={async e => {
                if (e.defaultPrevented) return
                if (editorDirty) {
                  const confirmed = await confirmDialog({
                    title: '放弃未保存更改',
                    message: '当前编辑尚未保存，确定新建订阅源吗？',
                    confirmLabel: '放弃并新建',
                    tone: 'danger',
                  })
                  if (!confirmed) return
                }
                detailReqSeqRef.current += 1
                setEditorDirty(false)
                setIsCreating(true)
                setActiveId(null)
                setActiveDetail(null)
                setDetailError('')
              }}
            >
              <span slot="icon" className="m3-slot-icon">
                {<Icon name="plus" size={14} />}
              </span>
              新建
            </M3eButton>
            <span className="m3-dropdown-root" style={{ display: 'inline-flex', position: 'relative' }}>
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
                    const menu = (t.parentElement as HTMLElement).querySelector(':scope > m3e-menu') as
                      (HTMLElement & { isOpen?: boolean; show?: (t: HTMLElement) => Promise<void> }) | null
                    if (menu && !menu.isOpen && menu.show) {
                      e.preventDefault()
                      void menu.show(t)
                    }
                  }
                }}
              >
                {
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="more" size={14} />}
                    </span>
                    更多
                  </M3eButton>
                }
              </span>
              <M3eMenu positionX="before" positionY="below">
                {(
                  [
                    {
                      key: 'url',
                      label: '网络导入 URL',
                      icon: <Icon name="cloudDownload" size={15} />,
                      onClick: () => setShowNetworkImport(true),
                    },
                    {
                      key: 'local',
                      label: '导入本地 JSON',
                      icon: <Icon name="importFile" size={15} />,
                      onClick: () => fileInputRef.current?.click(),
                    },
                    {
                      key: 'export',
                      label: '导出全部 (rssSources.json)',
                      icon: <Icon name="download" size={15} />,
                      onClick: () => {
                        window.location.href = api.rssExportUrl()
                      },
                    },
                    {
                      key: 'groups',
                      label: '管理分组',
                      icon: <Icon name="folder" size={15} />,
                      dividerBefore: true,
                      onClick: () => setShowGroupManager(true),
                    },
                    {
                      key: 'batch',
                      label: isBatchMode ? '退出批量模式' : '批量管理',
                      icon: <Icon name="checkCircle" size={15} />,
                      onClick: () => {
                        setIsBatchMode(prev => !prev)
                        setSelectedIds(new Set())
                      },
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
          </div>
        </div>

        <M3eTextField
          type="text"
          value={query}
          placeholder="搜索订阅源名称、URL 或分组…"
          clearable
          onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
          className="m3-text-field"
          style={{ width: '100%' } as CSSProperties}
        >
          <span slot="prefix" className="m3-field-prefix-icon">
            {<Icon name="search" size={16} />}
          </span>
        </M3eTextField>

        <div className="m3-row">
          <M3eDropdown
            value={groupFilter}
            aria-label="筛选分组"
            className="m3-select-inner"
            style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
              flex: 1,
              minWidth: 0,
            })}
            onChange={e => {
              const value = (e.currentTarget as M3eDropdownElement).value
              const nextValue = typeof value === 'string' ? value : ''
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
                ...groups.map(g => ({ value: g.name, label: `${g.name} (${g.sourceCount})` })),
              ] as Array<{ value: string; label: string; disabled?: boolean }>
            ).map(opt => (
              <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </M3eOption>
            ))}
          </M3eDropdown>
          <M3eDropdown
            value={statusFilter}
            aria-label="筛选状态"
            className="m3-select-inner"
            style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
              width: 132,
            })}
            onChange={e => {
              const value = (e.currentTarget as M3eDropdownElement).value
              const nextValue = typeof value === 'string' ? value : ''
              if (nextValue !== statusFilter) {
                setStatusFilter((nextValue as StatusFilter) || 'all')
              }
            }}
          >
            {(
              [
                { value: 'all', label: '全部状态' },
                { value: 'enabled', label: '仅已启用' },
                { value: 'disabled', label: '仅已禁用' },
                { value: 'login', label: '需登录/变量' },
              ] as Array<{ value: string; label: string; disabled?: boolean }>
            ).map(opt => (
              <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </M3eOption>
            ))}
          </M3eDropdown>
        </div>

        <div className="m3-sources-list-scroll m3-stack m3-gap-2">
          {loading ? (
            <div className="m3-empty-state" style={{ minHeight: 200 }}>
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
          ) : filtered.length === 0 ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="rss" size={26} />}</div>
                  <div className="m3-empty-title">
                    {
                      <div className="m3-stack m3-gap-1">
                        <span>没有匹配的订阅源</span>
                        <span className="m3-body-xs m3-muted">
                          可以通过上方“更多 → 网络导入/本地 JSON”导入 Android rssSources.json，或点击“新建”。
                        </span>
                      </div>
                    }
                  </div>
                </div>
              </div>
            </M3eCard>
          ) : (
            filtered.map(item => {
              const selectedRow = !isCreating && activeId === item.id
              const checked = selectedIds.has(item.id)
              const highlight = isBatchMode ? checked : selectedRow
              return (
                <M3eCard
                  key={item.id}
                  variant="outlined"
                  actionable={true}
                  className={[
                    'm3-card',
                    'm3-card-' + 'outlined',
                    (highlight ? 'm3-rss-row-active' : undefined) || '',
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
                    if (isBatchMode) {
                      setSelectedIds(prev => {
                        const next = new Set(prev)
                        if (next.has(item.id)) next.delete(item.id)
                        else next.add(item.id)
                        return next
                      })
                    } else {
                      void selectItem(item)
                    }
                  }}
                >
                  <div className="m3-card-body">
                    <div className="m3-between m3-gap-2">
                      <div className="m3-row m3-flex-1">
                        {isBatchMode && (
                          <span onClick={e => e.stopPropagation()}>
                            <M3eCheckbox
                              checked={checked}
                              onBeforeInput={e => e.preventDefault()}
                              aria-label={`选择订阅源 ${item.sourceName}`}
                              onClick={e => {
                                if (e.defaultPrevented) return
                                setSelectedIds(prev => {
                                  const next = new Set(prev)
                                  if (next.has(item.id)) next.delete(item.id)
                                  else next.add(item.id)
                                  return next
                                })
                              }}
                            />
                          </span>
                        )}
                        <div className="m3-stack m3-flex-1 m3-gap-0-5">
                          <div className="m3-row m3-gap-1-5">
                            <span className="m3-title-sm m3-truncate">{item.sourceName}</span>
                            {item.singleUrl && (
                              <span className="m3-tag m3-tag-tonal m3-tag-primary">
                                <span className="m3-tag-label">单源</span>
                              </span>
                            )}
                            {item.hasLogin && (
                              <M3eButton
                                variant="outlined"
                                size="extra-small"
                                type="button"
                                data-tone="neutral"
                                className="m3-btn m3-btn-xs"
                                onClick={e => {
                                  if (e.defaultPrevented) return
                                  e.stopPropagation()
                                  setLoginSource(item)
                                }}
                              >
                                登录
                              </M3eButton>
                            )}
                          </div>
                          <span className="m3-body-xs m3-muted m3-truncate">
                            {item.group || '未分组'} · {item.sourceUrl}
                          </span>
                        </div>
                      </div>
                      <span className="m3-source-inline-switch" onClick={e => e.stopPropagation()}>
                        <M3eSwitch
                          checked={item.enabled}
                          onBeforeInput={e => e.preventDefault()}
                          disabled={togglingIds.has(item.id)}
                          aria-label={`启用订阅源 ${item.sourceName}`}
                          onClick={e => {
                            if (e.defaultPrevented || togglingIds.has(item.id)) return
                            void handleToggleEnabled(item, !item.enabled)
                          }}
                        />
                      </span>
                    </div>
                  </div>
                </M3eCard>
              )
            })
          )}
        </div>
      </section>

      <section className="m3-sources-editor-pane">
        {isCreating ? (
          <RssSourceEditor
            detail={null}
            creating
            listCollapsed={listCollapsed}
            onToggleList={() => setListCollapsed(prev => !prev)}
            onBack={() => {
              detailReqSeqRef.current += 1
              setEditorDirty(false)
              setIsCreating(false)
              setActiveId(null)
              setActiveDetail(null)
              setDetailError('')
              onSelectId?.(null)
            }}
            onDirtyChange={setEditorDirty}
            onSaved={saved => {
              detailReqSeqRef.current += 1
              setEditorDirty(false)
              setIsCreating(false)
              setActiveDetail(saved)
              setActiveId(saved.id)
              onSelectId?.(saved.id)
              void loadList(saved.id)
            }}
            onDeleted={() => {
              detailReqSeqRef.current += 1
              setEditorDirty(false)
              setIsCreating(false)
              setActiveId(null)
              setActiveDetail(null)
              onSelectId?.(null)
              void loadList(null)
            }}
            onRefreshOrder={() => void loadList(activeId)}
          />
        ) : activeId ? (
          detailLoading ? (
            <div className="m3-empty-state m3-sources-empty">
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
                <span className="m3-body-sm m3-muted">正在加载订阅源详情…</span>
              </div>
            </div>
          ) : detailError ? (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-content">
                    <div className="m3-stack m3-gap-2">
                      <span>{detailError}</span>
                      <div className="m3-row">
                        <M3eButton
                          variant="tonal"
                          size="extra-small"
                          type="button"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            void loadDetail(activeId)
                          }}
                        >
                          重试
                        </M3eButton>
                        <M3eButton
                          variant="outlined"
                          size="extra-small"
                          type="button"
                          data-tone="neutral"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            detailReqSeqRef.current += 1
                            setEditorDirty(false)
                            setActiveId(null)
                            setActiveDetail(null)
                            setDetailError('')
                            onSelectId?.(null)
                          }}
                        >
                          返回列表
                        </M3eButton>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : activeDetail && activeDetail.id === activeId ? (
            <RssSourceEditor
              detail={activeDetail}
              creating={false}
              listCollapsed={listCollapsed}
              onToggleList={() => setListCollapsed(prev => !prev)}
              onBack={() => {
                detailReqSeqRef.current += 1
                setEditorDirty(false)
                setIsCreating(false)
                setActiveId(null)
                setActiveDetail(null)
                setDetailError('')
                onSelectId?.(null)
              }}
              onDirtyChange={setEditorDirty}
              onSaved={saved => {
                detailReqSeqRef.current += 1
                setEditorDirty(false)
                setIsCreating(false)
                setActiveDetail(saved)
                setActiveId(saved.id)
                onSelectId?.(saved.id)
                void loadList(saved.id)
              }}
              onDeleted={() => {
                detailReqSeqRef.current += 1
                setEditorDirty(false)
                setIsCreating(false)
                setActiveId(null)
                setActiveDetail(null)
                onSelectId?.(null)
                void loadList(null)
              }}
              onRefreshOrder={() => void loadList(activeId)}
            />
          ) : null
        ) : (
          <M3eCard variant="filled" className="m3-card m3-empty-card m3-sources-empty">
            <div className="m3-card-body m3-empty-card-body">
              <div className="m3-empty">
                <div className="m3-empty-icon">{<Icon name="rss" size={30} />}</div>
                <div className="m3-empty-title">
                  {
                    <div className="m3-stack m3-gap-1">
                      <span>选择或新建订阅源</span>
                      <span className="m3-body-xs m3-muted">
                        支持 Android Legado rssSources.json 规则编辑、在线调试、登录鉴权与批量管理。
                      </span>
                    </div>
                  }
                </div>
                <div className="m3-empty-action">
                  {
                    <div className="m3-row">
                      <M3eButton
                        variant="filled"
                        size="small"
                        type="button"
                        className="m3-btn m3-btn-sm"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setIsCreating(true)
                        }}
                      >
                        新建订阅源
                      </M3eButton>
                      <M3eButton
                        variant="outlined"
                        size="small"
                        type="button"
                        className="m3-btn m3-btn-sm"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setShowNetworkImport(true)
                        }}
                      >
                        网络导入
                      </M3eButton>
                    </div>
                  }
                </div>
              </div>
            </div>
          </M3eCard>
        )}
      </section>

      {showBatchToolbar && (
        <div
          role="toolbar"
          className="legado-batch-affix legado-batch-affix"
          aria-label="订阅源批量操作工具栏"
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
          <span className="m3-tag m3-tag-filled m3-tag-primary">
            <span className="m3-tag-label">
              {hiddenSelectedCount > 0
                ? `共选 ${selectedIds.size} 条（当前可见 ${visibleSelectedCount} 条）`
                : `已选 ${selectedIds.size} / ${filtered.length}`}
            </span>
          </span>
          <M3eButton
            variant="text"
            size="extra-small"
            type="button"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              setSelectedIds(new Set(filtered.map(s => s.id)))
            }}
          >
            全选当前
          </M3eButton>
          <M3eButton
            variant="text"
            size="extra-small"
            type="button"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              setSelectedIds(new Set())
            }}
          >
            清空
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={selectedIds.size === 0 || busyBatch}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || selectedIds.size === 0 || busyBatch) return
              void handleBatchAction('enable')
            }}
          >
            启用
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={selectedIds.size === 0 || busyBatch}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || selectedIds.size === 0 || busyBatch) return
              void handleBatchAction('disable')
            }}
          >
            禁用
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={selectedIds.size === 0 || busyBatch}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || selectedIds.size === 0 || busyBatch) return
              void handleBatchAction('set_group')
            }}
          >
            设分组
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={selectedIds.size === 0 || busyBatch}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || selectedIds.size === 0 || busyBatch) return
              void handleBatchAction('top')
            }}
          >
            置顶
          </M3eButton>
          <M3eButton
            variant="tonal"
            size="extra-small"
            type="button"
            disabled={selectedIds.size === 0 || busyBatch}
            data-tone="danger"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || selectedIds.size === 0 || busyBatch) return
              void handleBatchAction('delete')
            }}
          >
            删除
          </M3eButton>
          <M3eButton
            variant="filled"
            size="extra-small"
            type="button"
            className="m3-btn m3-btn-xs m3-batch-toolbar-done"
            onClick={e => {
              if (e.defaultPrevented) return
              setIsBatchMode(false)
              setSelectedIds(new Set())
            }}
          >
            完成
          </M3eButton>
        </div>
      )}

      {(showNetworkImport || localPreview) && (
        <NetworkImportModal
          mode="rss"
          initialPreview={localPreview}
          localLabel={localLabel}
          groups={groups.map(g => g.name)}
          onClose={() => {
            setShowNetworkImport(false)
            setLocalPreview(null)
            setLocalLabel('')
          }}
          onImported={() => void loadList(activeId)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {showGroupManager && (
        <SourceGroupManagerModal
          mode="rss"
          groups={groups}
          onChanged={() => void loadList(activeId)}
          onClose={() => setShowGroupManager(false)}
        />
      )}

      {loginSource && (
        <SourceLoginModal
          mode="rss"
          sourceId={loginSource.id}
          sourceName={loginSource.sourceName}
          onClose={() => setLoginSource(null)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}
    </div>
  )
}
