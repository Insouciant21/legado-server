import { M3eToolbar } from '@m3e/react/toolbar'
import { M3eBadge } from '@m3e/react/badge'
import { M3eChip, M3eChipSet, M3eFilterChip } from '@m3e/react/chips'
import { M3eCallout } from '@m3e/react/callout'
import { useId, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIcon } from '@m3e/react/icon'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eSwitch } from '@m3e/react/switch'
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
import '../../icons'
import { NetworkImportModal } from '../../NetworkImportModal'
import { SourceGroupManagerModal } from '../../SourceGroupManagerModal'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { RssSourceEditor } from './RssSourceEditor'
import { GroupMenuButton, LgwEmptyState, ShapeIcon, StatusPill } from '../../ui/EntityPrimitives'

function isInteractiveTarget(event: Event) {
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
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'

type Props = {
  selectedId?: string | null
  onSelectId?: (id: string | null) => void
}

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'login'

export default function RssSourcesPanel({ selectedId, onSelectId }: Props) {
  const menuId = useId()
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
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set())
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busyBatch, setBusyBatch] = useState(false)

  const [showNetworkImport, setShowNetworkImport] = useState(false)
  const [localPreview, setLocalPreview] = useState<NetworkImportPreview | null>(null)
  const [localLabel, setLocalLabel] = useState('')
  const [showGroupManager, setShowGroupManager] = useState(false)
  const [loginSource, setLoginSource] = useState<RssSourceSummary | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const detailReqSeqRef = useRef(0)
  const editorDirtyRef = useRef(false)
  editorDirtyRef.current = editorDirty



  // List refreshes only update card data; they never mutate editor selection/dirty state.
  const loadList = useCallback(async () => {
    setLoading(true)
    try {
      const [list, groupList] = await Promise.all([api.rssSources(), api.rssSourceGroups()])
      setSources(list)
      setGroups(groupList)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载订阅源失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  // Sync external navigation (e.g. "编辑订阅源规则" from RSS reader) into editor dialog,
  // only when the prop actually changes (not on local editor close or list refresh).
  const lastExternalSelectedIdRef = useRef<string | null>(selectedId ?? null)
  useEffect(() => {
    if (lastExternalSelectedIdRef.current === selectedId) return
    lastExternalSelectedIdRef.current = selectedId ?? null
    if (selectedId) {
      detailReqSeqRef.current += 1
      setIsCreating(false)
      setActiveId(selectedId)
    }
  }, [selectedId])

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

  const closeEditorDialog = useCallback(() => {
    detailReqSeqRef.current += 1
    setEditorDirty(false)
    setIsCreating(false)
    setActiveId(null)
    setActiveDetail(null)
    setDetailError('')
    lastExternalSelectedIdRef.current = null
    onSelectId?.(null)
  }, [onSelectId])
  const showBatchToolbar = isBatchMode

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
    lastExternalSelectedIdRef.current = item.id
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
        closeEditorDialog()
      }
      await loadList()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量操作失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const editorOpen = isCreating || Boolean(activeId)
  const handleNewClick = async () => {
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
    lastExternalSelectedIdRef.current = null
    onSelectId?.(null)
  }

  return (
    <div className="m3-stack" style={{ gap: 24, paddingBottom: isBatchMode ? 88 : 0 }}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.txt,application/json"
        style={{ display: 'none' }}
        onChange={e => void handleLocalImport(e.target.files?.[0])}
      />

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
              aria-label="搜索订阅源名称、URL 或分组"
              placeholder="搜索订阅源名称、URL 或分组…"
              value={query}
              autoComplete="off"
              onChange={event => setQuery(event.currentTarget.value)}
            />
          </M3eSearchBar>

          <div role="group" className="lgw-filter-chip-strip" aria-label="按状态筛选订阅源">
            {(
              [
                { key: 'all', label: `全部 (${sources.length})` },
                { key: 'enabled', label: `已启用 (${sources.filter(s => s.enabled).length})` },
                { key: 'disabled', label: `已禁用 (${sources.filter(s => !s.enabled).length})` },
                ...(sources.some(s => s.hasLogin)
                  ? [{ key: 'login', label: `需登录 (${sources.filter(s => s.hasLogin).length})` }]
                  : []),
              ] as ReadonlyArray<{ key: StatusFilter; label: string }>
            ).map(item => (
              <M3eFilterChip
                key={item.key}
                selected={statusFilter === item.key}
                onBeforeInput={e => e.preventDefault()}
                onClick={() => setStatusFilter(item.key)}
              >
                {item.label}
              </M3eFilterChip>
            ))}
          </div>

          <GroupMenuButton
            options={[
              ...groups.map(g => ({ value: g.name, label: g.name, count: g.sourceCount })),
              ...(ungroupedCount > 0 ? [{ value: UNGROUPED_SOURCE_GROUP, label: UNGROUPED_SOURCE_GROUP, count: ungroupedCount }] : []),
            ]}
            totalCount={sources.length}
            selected={groupFilter}
            onSelect={setGroupFilter}
          />
        </div>

        <div className="lgw-view-toolbar-actions">
          {isBatchMode ? (
            <M3eButton variant="filled" type="button" onClick={() => { setIsBatchMode(false); setSelectedIds(new Set()) }}>
              完成批量管理
            </M3eButton>
          ) : (
            <M3eButton variant="filled" type="button" onClick={() => void handleNewClick()}>
              <M3eIcon slot="icon" variant="rounded" name="add" />
              新建订阅源
            </M3eButton>
          )}

          <M3eIconButton type="button" aria-label="更多订阅源操作" onKeyDown={openMenuOnArrowDown}>
            <M3eIcon variant="rounded" name="more_vert" />
            <M3eMenuTrigger htmlFor={menuId} />
          </M3eIconButton>
          <M3eMenu id={menuId} positionX="before" positionY="below">
            <M3eMenuItem onClick={() => setShowNetworkImport(true)}>
              <M3eIcon slot="icon" variant="rounded" name="cloud_download" />
              网络导入 URL
            </M3eMenuItem>
            <M3eMenuItem onClick={() => fileInputRef.current?.click()}>
              <M3eIcon slot="icon" variant="rounded" name="file_open" />
              导入本地 JSON
            </M3eMenuItem>
            <M3eMenuItem onClick={() => { window.location.href = api.rssExportUrl() }}>
              <M3eIcon slot="icon" variant="rounded" name="download" />
              导出全部 (rssSources.json)
            </M3eMenuItem>
            <M3eMenuGap />
            <M3eMenuItem onClick={() => setShowGroupManager(true)}>
              <M3eIcon slot="icon" variant="rounded" name="folder" />
              管理分组
            </M3eMenuItem>
            {!isBatchMode && (
              <M3eMenuItem onClick={() => { setIsBatchMode(true); setSelectedIds(new Set()) }}>
                <M3eIcon slot="icon" variant="rounded" name="check_circle" />
                批量管理
              </M3eMenuItem>
            )}
          </M3eMenu>
        </div>
      </div>

      {loading && sources.length === 0 ? (
        <div className="lgw-empty-state" role="status">
          <M3eLoadingIndicator />
          <p>正在加载订阅源…</p>
        </div>
      ) : sources.length === 0 ? (
        <LgwEmptyState
          icon="rss_feed"
          shape="soft-burst"
          title="尚未添加订阅源"
          description="支持导入 Android rssSources.json、从网络 URL 导入，或手动新建 RSS 与单源规则。"
          action={
            <>
              <M3eButton variant="filled" onClick={() => void handleNewClick()}>
                <M3eIcon slot="icon" variant="rounded" name="add" />
                新建订阅源
              </M3eButton>
              <M3eButton variant="tonal" onClick={() => setShowNetworkImport(true)}>
                网络导入
              </M3eButton>
            </>
          }
        />
      ) : filtered.length === 0 ? (
        <LgwEmptyState
          icon="search"
          shape="4-leaf-clover"
          title="没有匹配的订阅源"
          description="调整搜索关键字或筛选条件后重试。"
          action={
            <M3eButton variant="tonal" onClick={() => { setQuery(''); setStatusFilter('all'); setGroupFilter('') }}>
              重置筛选
            </M3eButton>
          }
        />
      ) : (
        <div className="lgw-card-grid">
          {filtered.map(item => {
            const checked = selectedIds.has(item.id)
            return (
              <M3eCard
                key={item.id}
                variant="outlined"
                className={`lgw-entity-card${isBatchMode && checked ? ' m3-card-selected' : ''}`}
                style={{ cursor: 'pointer' } as CSSProperties}
                onClick={e => {
                  if (isInteractiveTarget(e)) return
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
                <div className="lgw-entity-header">
                  <div className="lgw-entity-title-row">
                    {isBatchMode ? (
                      <span className="lgw-card-checkbox-wrap" onClick={e => e.stopPropagation()}>
                        <M3eCheckbox
                          checked={checked}
                          onBeforeInput={e => e.preventDefault()}
                          aria-label={`选择订阅源 ${item.sourceName}`}
                          onClick={() => setSelectedIds(prev => {
                            const next = new Set(prev)
                            if (next.has(item.id)) next.delete(item.id)
                            else next.add(item.id)
                            return next
                          })}
                        />
                      </span>
                    ) : null}
                    <ShapeIcon
                      icon={item.singleUrl ? 'open_in_new' : 'rss_feed'}
                      shape={item.singleUrl ? 'pill' : '4-leaf-clover'}
                      tone={item.singleUrl ? 'secondary' : 'primary'}
                    />
                    <div className="lgw-entity-names">
                      <span className="lgw-entity-name">{item.sourceName}</span>
                      <span className="lgw-entity-sub lgw-mono" title={item.sourceUrl}>{item.sourceUrl}</span>
                    </div>
                  </div>
                  <div className="lgw-entity-header-side">
                    <StatusPill tone={item.enabled ? 'on' : 'off'}>{item.enabled ? '启用' : '停用'}</StatusPill>
                    {!isBatchMode && (
                      <M3eSwitch
                        icons="both"
                        checked={item.enabled}
                        disabled={togglingIds.has(item.id)}
                        aria-label={`启用订阅源 ${item.sourceName}`}
                        onBeforeInput={e => e.preventDefault()}
                        onClick={e => {
                          if (e.defaultPrevented || togglingIds.has(item.id)) return
                          void handleToggleEnabled(item, !item.enabled)
                        }}
                      />
                    )}
                  </div>
                </div>

                <div className="lgw-entity-body">
                  <M3eChipSet>
                    <M3eChip variant="elevated">
                      <M3eIcon slot="icon" variant="rounded" name="folder" />
                      {item.group || '未分组'}
                    </M3eChip>
                    {item.singleUrl ? <M3eChip>单源</M3eChip> : null}
                    {item.hasSearch ? <M3eChip>支持搜索</M3eChip> : null}
                    {item.hasLogin ? <M3eChip>需登录</M3eChip> : null}
                    {item.hasVariable ? <M3eChip>变量</M3eChip> : null}
                  </M3eChipSet>
                </div>

                <div className="lgw-entity-actions" onClick={e => e.stopPropagation()}>
                  <div className="lgw-action-row">
                    <M3eButton variant="tonal" type="button" onClick={() => void selectItem(item)}>
                      <M3eIcon slot="icon" variant="rounded" name="edit" />
                      编辑规则
                    </M3eButton>
                    {item.hasLogin && (
                      <M3eButton variant="outlined" type="button" onClick={() => setLoginSource(item)}>
                        <M3eIcon slot="icon" variant="rounded" name="key" />
                        登录
                      </M3eButton>
                    )}
                  </div>
                  <div className="lgw-action-end">
                    <M3eIconButton aria-label={`编辑 ${item.sourceName}`} onClick={() => void selectItem(item)}>
                      <M3eIcon variant="rounded" name="edit" />
                    </M3eIconButton>
                  </div>
                </div>
              </M3eCard>
            )
          })}
        </div>
      )}

      {/* Editor Dialog */}
      {editorOpen ? (
        isCreating ? (
          <RssSourceEditor
            detail={null}
            creating
            inDialog
            onCloseDialog={closeEditorDialog}
            onSaved={() => {
              void loadList()
            }}
            onDeleted={() => {
              void loadList()
            }}
            onRefreshOrder={() => void loadList()}
          />
        ) : detailLoading ? (
          <M3eDialog open dismissible className="lgw-dialog" onClosed={closeEditorDialog}>
            <span slot="header">加载订阅源</span>
            <div className="lgw-dialog-body">
              <div className="m3-row m3-gap-2-5" role="status">
                <M3eLoadingIndicator />
                <span className="m3-body-sm m3-muted">正在加载订阅源详情…</span>
              </div>
            </div>
          </M3eDialog>
        ) : detailError ? (
          <M3eDialog open dismissible className="lgw-dialog" onClosed={closeEditorDialog}>
            <span slot="header">无法加载订阅源</span>
            <div className="lgw-dialog-body">
              <M3eCallout variant="error" role="alert">{detailError}</M3eCallout>
            </div>
            <div slot="actions" className="lgw-dialog-actions-end">
              <M3eButton variant="text" onClick={closeEditorDialog}>关闭</M3eButton>
              <M3eButton variant="filled" onClick={() => activeId && void loadDetail(activeId)}>重试</M3eButton>
            </div>
          </M3eDialog>
        ) : activeDetail && activeDetail.id === activeId ? (
          <RssSourceEditor
            detail={activeDetail}
            creating={false}
            inDialog
            onCloseDialog={closeEditorDialog}
            onDirtyChange={setEditorDirty}
            onSaved={() => {
              void loadList()
            }}
            onDeleted={() => {
              detailReqSeqRef.current += 1
              setEditorDirty(false)
              setIsCreating(false)
              setActiveId(null)
              setActiveDetail(null)
              onSelectId?.(null)
              void loadList()
            }}
            onRefreshOrder={() => void loadList()}
          />
        ) : null
      ) : null}

      {showBatchToolbar && (
        <M3eToolbar
          elevated
          className="legado-batch-affix"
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
          <div className="m3-batch-toolbar-actions">
            <M3eBadge className="m3-tag m3-tag-filled m3-tag-primary">{hiddenSelectedCount > 0
                  ? `共选 ${selectedIds.size} 条（当前可见 ${visibleSelectedCount} 条）`
                  : `已选 ${selectedIds.size} / ${filtered.length}`}</M3eBadge>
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
        </M3eToolbar>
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
          onImported={() => void loadList()}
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
          onChanged={() => void loadList()}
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
