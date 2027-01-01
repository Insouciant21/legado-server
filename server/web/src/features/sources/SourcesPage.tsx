import { M3eToolbar } from '@m3e/react/toolbar'
import { useId, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eIcon } from '@m3e/react/icon'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eChip, M3eChipSet, M3eFilterChip } from '@m3e/react/chips'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eSplitButton } from '@m3e/react/split-button'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eTooltip } from '@m3e/react/tooltip'
import {
  api,
  NetworkImportPreview,
  SourceGroupSummary,
  SourceSummary,
  splitSourceGroups,
  UNGROUPED_SOURCE_GROUP,
} from '../../api'
import { confirmDialog } from '../../ConfirmDialog'
import { NetworkImportModal } from '../../NetworkImportModal'
import { SourceGroupManagerModal } from '../../SourceGroupManagerModal'
import { SourceHealthModal } from '../../SourceHealthModal'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'
import {
  GroupMenuButton,
  LgwEmptyState,
  LgwKpiCard,
  ShapeIcon,
  StatusPill,
  toDomId,
} from '../../ui/EntityPrimitives'
import { SourceEditor } from './SourceEditor'
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'login'

const SOURCE_TYPE_LABELS: Record<number, string> = {
  0: '',
  1: '音频',
  2: '漫画',
  3: '文件',
  4: '视频',
}

function sourceShapeMeta(source: SourceSummary) {
  const type = source.bookSourceType ?? 0
  if (type === 2) return { icon: 'image', shape: 'pill' as const, tone: 'secondary' as const }
  if (type === 1) return { icon: 'volume_up', shape: '4-leaf-clover' as const, tone: 'tertiary' as const }
  if (type >= 3) return { icon: 'description', shape: 'gem' as const, tone: 'origin' as const }
  return { icon: 'menu_book', shape: '9-sided-cookie' as const, tone: 'primary' as const }
}

function isInteractiveTarget(event: Event) {
  const path = event.composedPath ? event.composedPath() : [event.target]
  for (const node of path) {
    if (node === event.currentTarget) break
    if (node instanceof HTMLElement) {
      if (
        node.closest(
          'm3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-slider, m3e-filter-chip, m3e-assist-chip, m3e-menu-item',
        ) ||
        node.tagName === 'BUTTON' ||
        node.tagName === 'INPUT' ||
        (node.tagName === 'A' && node.getAttribute('href'))
      ) {
        return true
      }
    }
  }
  return false
}

export default function SourcesPage({
  selected,
  onSelect,
  onSourcesChange,
}: {
  selected: SourceSummary | null
  onSelect: (source: SourceSummary | null) => void
  onSourcesChange: (sources: SourceSummary[]) => void
}) {
  const menuId = useId()
  const cardMenuPrefix = useId()
  const [sources, setSources] = useState<SourceSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [groupSummaries, setGroupSummaries] = useState<SourceGroupSummary[]>([])
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [importing, setImporting] = useState(false)
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [editorSession, setEditorSession] = useState(0)
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set())
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [showHealthModal, setShowHealthModal] = useState(false)
  const [showGroupManager, setShowGroupManager] = useState(false)
  const [busyBatch, setBusyBatch] = useState(false)
  const [loginModalSource, setLoginModalSource] = useState<SourceSummary | null>(null)
  const [showNetworkImport, setShowNetworkImport] = useState(false)
  const importFileInputRef = useRef<HTMLInputElement>(null)
  const [localImportPreview, setLocalImportPreview] = useState<NetworkImportPreview | null>(null)
  const [localImportLabel, setLocalImportLabel] = useState('')
  const selectedIdRef = useRef<string | null>(selected?.id ?? null)
  selectedIdRef.current = selected?.id ?? null

  const editorOpen = Boolean(selected) || isCreating

  const load = useCallback(async (selectIdAfterLoad?: string): Promise<SourceSummary[]> => {
    try {
      const values = await api.sources(query)
      setSources(values)
      onSourcesChange(values)
      void api.sourceGroups().then(setGroupSummaries).catch(() => undefined)
      const targetId = selectIdAfterLoad ?? selectedIdRef.current
      if (targetId) {
        const refreshed = values.find(item => item.id === targetId) ?? null
        if (refreshed) {
          onSelect(refreshed)
        } else if (selectIdAfterLoad) {
          onSelect(null)
        }
      }
      return values
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '无法载入书源')
      return []
    } finally {
      setLoading(false)
    }
  }, [onSelect, onSourcesChange, query])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 180)
    return () => window.clearTimeout(timer)
  }, [load])

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of sources) {
      for (const token of splitSourceGroups(s.group)) set.add(token)
    }
    return Array.from(set).sort()
  }, [sources])

  const ungroupedSourceCount = useMemo(
    () => sources.filter(s => splitSourceGroups(s.group).length === 0).length,
    [sources],
  )

  const counts = useMemo(() => {
    let enabled = 0
    let login = 0
    for (const s of sources) {
      if (s.enabled) enabled += 1
      if (s.hasLogin) login += 1
    }
    return { all: sources.length, enabled, disabled: sources.length - enabled, login }
  }, [sources])

  const filteredSources = useMemo(() => {
    return sources.filter(source => {
      if (statusFilter === 'enabled' && !source.enabled) return false
      if (statusFilter === 'disabled' && source.enabled) return false
      if (statusFilter === 'login' && !source.hasLogin) return false

      if (groupFilter) {
        const tokens = splitSourceGroups(source.group)
        if (groupFilter === UNGROUPED_SOURCE_GROUP && tokens.length > 0) return false
        if (groupFilter !== UNGROUPED_SOURCE_GROUP && !tokens.some(token => token === groupFilter)) return false
      }
      if (query) {
        const q = query.toLowerCase()
        return (
          source.name.toLowerCase().includes(q)
          || source.url.toLowerCase().includes(q)
          || (source.group ?? '').toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [sources, statusFilter, groupFilter, query])

  const handleStartCreate = () => {
    setIsBatchMode(false)
    setSelectedIds(new Set())
    setEditorSession(s => s + 1)
    setIsCreating(true)
    onSelect(null)
  }

  const handleEditSource = (source: SourceSummary) => {
    if (isBatchMode) {
      toggleSelect(source.id)
      return
    }
    setEditorSession(s => s + 1)
    setIsCreating(false)
    onSelect(source)
  }

  const closeEditor = useCallback(() => {
    setIsCreating(false)
    onSelect(null)
    void load()
  }, [load, onSelect])

  const handleInlineToggle = async (source: SourceSummary, nextEnabled: boolean) => {
    if (togglingIds.has(source.id)) return
    setTogglingIds(prev => new Set(prev).add(source.id))
    setSources(prev => prev.map(item => (item.id === source.id ? { ...item, enabled: nextEnabled } : item)))
    try {
      await api.batchSources(nextEnabled ? 'enable' : 'disable', [source.id])
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换状态失败')
      await load()
    } finally {
      setTogglingIds(prev => {
        const next = new Set(prev)
        next.delete(source.id)
        return next
      })
    }
  }

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleBatchEnable = async () => {
    if (selectedIds.size === 0) return
    setBusyBatch(true)
    try {
      const resp = await api.batchSources('enable', Array.from(selectedIds))
      toast.success(`已批量启用 ${resp.affected} 个书源`)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '启用失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const handleBatchDisable = async () => {
    if (selectedIds.size === 0) return
    setBusyBatch(true)
    try {
      const resp = await api.batchSources('disable', Array.from(selectedIds))
      toast.success(`已批量停用 ${resp.affected} 个书源`)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '停用失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0) return
    const selectedSources = sources.filter(s => selectedIds.has(s.id))
    const namesSummary = selectedSources.slice(0, 3).map(s => s.name).join('、') + (selectedSources.length > 3 ? ` 等共 ${selectedSources.length} 项` : '')
    const confirmed = await confirmDialog({
      title: '彻底删除书源',
      message: `确定要彻底删除选中的 ${selectedIds.size} 个书源吗？\n（${namesSummary}）\n删除后不可恢复！`,
      confirmLabel: '彻底删除',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusyBatch(true)
    try {
      const resp = await api.batchSources('delete', Array.from(selectedIds))
      toast.success(`已删除 ${resp.affected} 个书源`)
      setSelectedIds(new Set())
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const handleExport = async (ids?: string[]) => {
    try {
      const targetIds = ids ?? sources.map(s => s.id)
      if (targetIds.length === 0) {
        toast.info('没有可导出的书源')
        return
      }
      const exportStrings = await api.exportSources(targetIds)
      const parsedList = exportStrings.map(str => { try { return JSON.parse(str) } catch { return null } }).filter(Boolean)
      const blob = new Blob([JSON.stringify(parsedList, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `legado_sources_export_${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success(`已导出 ${parsedList.length} 个书源`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出失败')
    }
  }

  const importSources = async (file: File | undefined) => {
    if (!file) return
    setImporting(true)
    try {
      const rawText = await file.text()
      const result = await api.previewLocalSourceJson(rawText, file.name)
      setLocalImportPreview(result)
      setLocalImportLabel(file.name)
      setShowNetworkImport(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : '书源格式无效'
      toast.error(message)
    } finally {
      setImporting(false)
    }
  }

  const statusChips: Array<{ key: StatusFilter; label: string }> = [
    { key: 'all', label: `全部 (${counts.all})` },
    { key: 'enabled', label: `启用 (${counts.enabled})` },
    { key: 'disabled', label: `停用 (${counts.disabled})` },
    ...(counts.login > 0 ? [{ key: 'login' as const, label: `需登录 (${counts.login})` }] : []),
  ]

  const activeFilterCount = (statusFilter !== 'all' ? 1 : 0) + (groupFilter ? 1 : 0) + (query.trim() ? 1 : 0)

  return (
    <div className="m3-stack" style={{ gap: 24, paddingBottom: isBatchMode ? 88 : 0 }}>
      {/* BotGateway view toolbar: search + filter chips left, primary create + more menu right */}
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
              aria-label="搜索书源"
              placeholder="搜索书源名称、URL 或分组…"
              value={query}
              autoComplete="off"
              onChange={event => setQuery(event.currentTarget.value)}
            />
          </M3eSearchBar>

          <div role="group" className="lgw-filter-chip-strip" aria-label="按状态筛选书源">
            {statusChips.map(item => (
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
              ...groupSummaries.map(g => ({ value: g.name, label: g.name, count: g.sourceCount })),
              ...(ungroupedSourceCount > 0 ? [{ value: UNGROUPED_SOURCE_GROUP, label: UNGROUPED_SOURCE_GROUP, count: ungroupedSourceCount }] : []),
            ]}
            totalCount={sources.length}
            selected={groupFilter}
            onSelect={setGroupFilter}
          />
        </div>

        <div className="lgw-view-toolbar-actions">
          {isBatchMode ? (
            <M3eButton variant="filled" type="button" onClick={() => { setIsBatchMode(false); setSelectedIds(new Set()) }}>
              <M3eIcon slot="icon" variant="rounded" name="check" />
              完成
            </M3eButton>
          ) : (
            <M3eButton variant="filled" type="button" onClick={handleStartCreate}>
              <M3eIcon slot="icon" variant="rounded" name="add" />
              新建书源
            </M3eButton>
          )}

          <M3eIconButton type="button" aria-label="更多书源操作" onKeyDown={openMenuOnArrowDown}>
            <M3eIcon variant="rounded" name="more_vert" />
            <M3eMenuTrigger htmlFor={menuId} />
          </M3eIconButton>
          <M3eMenu id={menuId} positionX="before" positionY="below">
            <M3eMenuItem onClick={() => setShowNetworkImport(true)} disabled={importing}>
              <M3eIcon slot="icon" variant="rounded" name="upload" />
              导入书源
            </M3eMenuItem>
            <M3eMenuItem onClick={() => importFileInputRef.current?.click()}>
              <M3eIcon slot="icon" variant="rounded" name="file_open" />
              导入 JSON 文件
            </M3eMenuItem>
            <M3eMenuItem onClick={() => setShowNetworkImport(true)}>
              <M3eIcon slot="icon" variant="rounded" name="cloud_download" />
              网络 URL 导入
            </M3eMenuItem>
            <M3eMenuItem onClick={() => void handleExport()}>
              <M3eIcon slot="icon" variant="rounded" name="download" />
              导出全部书源
            </M3eMenuItem>
            <M3eMenuGap />
            <M3eMenuItem onClick={() => setShowHealthModal(true)}>
              <M3eIcon slot="icon" variant="rounded" name="monitor_heart" />
              书源体检
            </M3eMenuItem>
            <M3eMenuItem onClick={() => setShowGroupManager(true)}>
              <M3eIcon slot="icon" variant="rounded" name="folder" />
              分组管理
            </M3eMenuItem>
            {!isBatchMode && (
              <M3eMenuItem onClick={() => { setIsBatchMode(true); setSelectedIds(new Set()) }}>
                <M3eIcon slot="icon" variant="rounded" name="format_list_bulleted" />
                批量选择
              </M3eMenuItem>
            )}
          </M3eMenu>
        </div>
      </div>

      <input
        ref={importFileInputRef}
        type="file"
        accept="application/json,.json,text/plain,.txt,*"
        style={{ display: 'none' }}
        onChange={event => {
          const file = event.target.files?.[0]
          if (file) void importSources(file)
          event.target.value = ''
        }}
      />

      {/* Clickable Bento KPI cards (BotGateway overview style) */}
      {!loading && sources.length > 0 && (
        <section className="lgw-bento-kpi" aria-label="书源概览">
          <LgwKpiCard
            label="书源总数"
            value={sources.length}
            icon="hub"
            shape="9-sided-cookie"
            tone="primary"
            meta={
              <>
                <span className="lgw-kpi-badge on">{counts.enabled} 启用</span>
                <span>{allGroups.length} 分组</span>
              </>
            }
            onClick={() => {
              setStatusFilter('all')
              setGroupFilter('')
              setQuery('')
            }}
          />
          <LgwKpiCard
            label="已启用"
            value={counts.enabled}
            icon="check_circle"
            shape="4-leaf-clover"
            tone="secondary"
            meta={
              <>
                <span className="lgw-kpi-badge on">可用</span>
                <span>停用 {counts.disabled}</span>
              </>
            }
            onClick={() => setStatusFilter(statusFilter === 'enabled' ? 'all' : 'enabled')}
          />
          <LgwKpiCard
            label="登录鉴权"
            value={counts.login}
            icon="key"
            shape="12-sided-cookie"
            tone="tertiary"
            meta={<><span className="lgw-kpi-badge warn">{counts.login} 需登录</span><span>账号 / Cookie 鉴权</span></>}
            onClick={() => setStatusFilter(statusFilter === 'login' ? 'all' : 'login')}
          />
          <LgwKpiCard
            label="分组"
            value={allGroups.length}
            icon="folder"
            shape="flower"
            tone="origin"
            meta={<><span className="lgw-kpi-badge off">{allGroups.length} 组</span><span>点击管理分组与归类</span></>}
            onClick={() => setShowGroupManager(true)}
          />
        </section>
      )}

      {isBatchMode && (
        <div className="lgw-toolbar-row">
          <M3eButton variant="outlined" type="button" onClick={() => setSelectedIds(new Set(filteredSources.map(s => s.id)))}>
            全选当前 ({filteredSources.length})
          </M3eButton>
          <M3eButton variant="text" type="button" onClick={() => setSelectedIds(new Set())}>
            清空选择
          </M3eButton>
          <StatusPill tone="primary">已选 {selectedIds.size}</StatusPill>
        </div>
      )}

      {loading ? (
        <div className="lgw-empty-state" role="status">
          <M3eLoadingIndicator />
          <p>正在载入书源…</p>
        </div>
      ) : sources.length === 0 ? (
        <LgwEmptyState
          icon="sensors"
          shape="9-sided-cookie"
          title="尚未导入书源"
          description="导入 Android Legado 书源 JSON 或从网络 URL 获取书源后即可开始搜索与阅读。"
          action={
            <>
              <M3eButton variant="filled" onClick={handleStartCreate}>
                <M3eIcon slot="icon" variant="rounded" name="add" />
                新建书源
              </M3eButton>
              <M3eButton variant="tonal" onClick={() => setShowNetworkImport(true)}>
                <M3eIcon slot="icon" variant="rounded" name="cloud_download" />
                网络导入
              </M3eButton>
            </>
          }
        />
      ) : filteredSources.length === 0 ? (
        <LgwEmptyState
          icon="search"
          shape="4-leaf-clover"
          title="没有匹配的书源"
          description={`当前筛选条件下没有结果${activeFilterCount > 0 ? `（${activeFilterCount} 项筛选生效中）` : ''}。`}
          action={
            <M3eButton
              variant="tonal"
              onClick={() => {
                setQuery('')
                setStatusFilter('all')
                setGroupFilter('')
              }}
            >
              重置筛选
            </M3eButton>
          }
        />
      ) : (
        <div className="lgw-card-grid">
          {filteredSources.map(source => {
            const shapeMeta = sourceShapeMeta(source)
            const typeLabel = SOURCE_TYPE_LABELS[source.bookSourceType ?? 0] ?? ''
            const isToggling = togglingIds.has(source.id)
            const isChecked = selectedIds.has(source.id)
            const safeKey = toDomId('src', source.id)
            const cardMenuId = `${cardMenuPrefix}${safeKey}`

            return (
              <M3eCard
                key={source.id}
                variant="outlined"
                className={`lgw-entity-card${isChecked ? ' m3-card-selected' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={e => {
                  if (isInteractiveTarget(e)) return
                  handleEditSource(source)
                }}
              >
                <div className="lgw-entity-header">
                  <div className="lgw-entity-title-row">
                    {isBatchMode ? (
                      <span className="lgw-card-checkbox-wrap" onClick={e => e.stopPropagation()}>
                        <M3eCheckbox
                          checked={isChecked}
                          onBeforeInput={e => e.preventDefault()}
                          aria-label={`选择书源 ${source.name}`}
                          onClick={() => toggleSelect(source.id)}
                        />
                      </span>
                    ) : null}
                    <ShapeIcon icon={shapeMeta.icon} shape={shapeMeta.shape} tone={shapeMeta.tone} />
                    <div className="lgw-entity-names">
                      <span className="lgw-entity-name">{source.name}</span>
                      <span className="lgw-entity-sub lgw-mono" title={source.url}>{source.url}</span>
                    </div>
                  </div>
                  <div className="lgw-entity-header-side">
                    <StatusPill tone={source.enabled ? 'on' : 'off'}>{source.enabled ? '启用' : '停用'}</StatusPill>
                    {!isBatchMode && (
                      <M3eSwitch
                        icons="both"
                        checked={source.enabled}
                        disabled={isToggling}
                        aria-label={`启用书源 ${source.name}`}
                        onBeforeInput={e => e.preventDefault()}
                        onClick={e => {
                          if (e.defaultPrevented || isToggling) return
                          void handleInlineToggle(source, !source.enabled)
                        }}
                      />
                    )}
                  </div>
                </div>

                <div className="lgw-entity-body">
                  <M3eChipSet>
                    {source.group ? (
                      <M3eChip variant="elevated">
                        <M3eIcon slot="icon" variant="rounded" name="folder" />
                        {splitSourceGroups(source.group).slice(0, 2).join('、')}
                        {splitSourceGroups(source.group).length > 2 ? '…' : ''}
                      </M3eChip>
                    ) : (
                      <M3eChip>未分组</M3eChip>
                    )}
                    {typeLabel ? (
                      <M3eChip>
                        <M3eIcon slot="icon" variant="rounded" name={source.bookSourceType === 2 ? 'image' : 'auto_stories'} />
                        {typeLabel}
                      </M3eChip>
                    ) : null}
                    {source.hasLogin ? <M3eChip>需登录</M3eChip> : null}
                    {source.enabledExplore ? <M3eChip>发现</M3eChip> : null}
                  </M3eChipSet>
                </div>

                <div className="lgw-entity-actions" onClick={e => e.stopPropagation()}>
                  <div className="lgw-action-row">
                    <M3eSplitButton variant="tonal">
                      <M3eButton slot="leading-button" type="button" onClick={() => handleEditSource(source)}>
                        <M3eIcon slot="icon" variant="rounded" name="edit" />
                        编辑规则
                      </M3eButton>
                      <M3eIconButton slot="trailing-button" aria-label={`更多 ${source.name} 操作`}>
                        <M3eIcon variant="rounded" name="keyboard_arrow_down" />
                        <M3eMenuTrigger htmlFor={cardMenuId} />
                      </M3eIconButton>
                    </M3eSplitButton>
                    <M3eMenu id={cardMenuId} positionX="before">
                      <M3eMenuItem onClick={() => void handleExport([source.id])}>
                        <M3eIcon slot="icon" variant="rounded" name="download" />
                        导出 JSON
                      </M3eMenuItem>
                      {source.hasLogin ? (
                        <M3eMenuItem onClick={() => setLoginModalSource(source)}>
                          <M3eIcon slot="icon" variant="rounded" name="key" />
                          登录书源
                        </M3eMenuItem>
                      ) : null}
                      <M3eMenuItem
                        onClick={async () => {
                          const confirmed = await confirmDialog({
                            title: '删除书源',
                            message: `确定删除“${source.name}”？删除后不可恢复。`,
                            confirmLabel: '删除',
                            tone: 'danger',
                          })
                          if (!confirmed) return
                          try {
                            await api.remove(source.id)
                            toast.success(`已删除“${source.name}”`)
                            await load()
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : '删除失败')
                          }
                        }}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="delete" />
                        删除书源
                      </M3eMenuItem>
                    </M3eMenu>

                    {source.hasLogin && (
                      <M3eButton variant="outlined" type="button" onClick={() => setLoginModalSource(source)}>
                        <M3eIcon slot="icon" variant="rounded" name="key" />
                        登录
                      </M3eButton>
                    )}
                  </div>

                  <div className="lgw-action-end">
                    <M3eIconButton
                      id={`edit-${safeKey}`}
                      aria-label={`编辑 ${source.name}`}
                      onClick={() => handleEditSource(source)}
                    >
                      <M3eIcon variant="rounded" name="edit" />
                    </M3eIconButton>
                    <M3eTooltip htmlFor={`edit-${safeKey}`} position="above">
                      编辑书源
                    </M3eTooltip>
                  </div>
                </div>
              </M3eCard>
            )
          })}
        </div>
      )}

      {/* Book source editor dialog */}
      {editorOpen && (
        <SourceEditor
          key={`editor-${editorSession}`}
          selected={selected}
          isCreating={isCreating}
          inDialog
          onCloseDialog={closeEditor}
          onSaved={() => { void load() }}
          onCreated={() => { void load() }}
          onDeleted={() => { void load() }}
          onRequestLogin={source => setLoginModalSource(source)}
          onOpenLogin={source => setLoginModalSource(source)}
        />
      )}

      {/* Floating Batch Toolbar */}
      {isBatchMode && (
        <M3eToolbar
          elevated
          className="legado-batch-affix"
          aria-label="书源批量操作工具栏"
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
            <StatusPill tone="primary">已选 {selectedIds.size} / {filteredSources.length}</StatusPill>
            <M3eButton variant="text" size="extra-small" type="button" className="m3-btn m3-btn-xs" onClick={() => setSelectedIds(new Set(filteredSources.map(s => s.id)))}>
              全选
            </M3eButton>
            <M3eButton variant="text" size="extra-small" type="button" className="m3-btn m3-btn-xs" onClick={() => setSelectedIds(new Set())}>
              全不选
            </M3eButton>
            <M3eButton variant="outlined" size="extra-small" type="button" disabled={selectedIds.size === 0 || busyBatch} className="m3-btn m3-btn-xs" onClick={() => void handleBatchEnable()}>
              批量启用
            </M3eButton>
            <M3eButton variant="outlined" size="extra-small" type="button" disabled={selectedIds.size === 0 || busyBatch} className="m3-btn m3-btn-xs" onClick={() => void handleBatchDisable()}>
              批量停用
            </M3eButton>
            <M3eButton variant="outlined" size="extra-small" type="button" disabled={selectedIds.size === 0 || busyBatch} className="m3-btn m3-btn-xs" onClick={() => void handleExport(Array.from(selectedIds))}>
              导出选中
            </M3eButton>
            <M3eButton variant="tonal" size="extra-small" type="button" disabled={selectedIds.size === 0 || busyBatch} data-tone="danger" className="m3-btn m3-btn-xs" onClick={() => void handleBatchDelete()}>
              批量删除
            </M3eButton>
            <M3eButton variant="filled" size="extra-small" type="button" className="m3-btn m3-btn-xs m3-batch-toolbar-done" onClick={() => { setIsBatchMode(false); setSelectedIds(new Set()) }}>
              完成
            </M3eButton>
          </div>
        </M3eToolbar>
      )}

      {showHealthModal && (
        <SourceHealthModal
          sources={sources}
          onClose={() => setShowHealthModal(false)}
          onSourcesChange={() => void load()}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {showGroupManager && (
        <SourceGroupManagerModal
          groups={groupSummaries}
          onChanged={() => void load()}
          onClose={() => setShowGroupManager(false)}
        />
      )}

      {loginModalSource && (
        <SourceLoginModal
          sourceId={loginModalSource.id}
          sourceName={loginModalSource.name}
          onClose={() => setLoginModalSource(null)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {showNetworkImport && (
        <NetworkImportModal
          groups={allGroups}
          initialPreview={localImportPreview}
          localLabel={localImportLabel}
          onClose={() => {
            setShowNetworkImport(false)
            setLocalImportPreview(null)
            setLocalImportLabel('')
          }}
          onImported={() => void load()}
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
