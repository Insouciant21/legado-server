import { M3eToolbar } from '@m3e/react/toolbar'
import { M3eCard } from '@m3e/react/card'
import { M3eBadge } from '@m3e/react/badge'
import { M3eCallout } from '@m3e/react/callout'
import { useId, useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eList, M3eListItem } from '@m3e/react/list'
import { M3eSearchBar } from '@m3e/react/search'
import { M3eIcon } from '@m3e/react/icon'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { api, NetworkImportPreview, SourceGroupSummary, SourceRecord, SourceSummary, UNGROUPED_SOURCE_GROUP } from '../../api'
import { confirmDialog } from '../../ConfirmDialog'
import { decodeDropdownValue, encodeDropdownValue } from '../../dropdownValue'
import '../../icons'
import { NetworkImportModal } from '../../NetworkImportModal'
import { SourceGroupManagerModal } from '../../SourceGroupManagerModal'
import { SourceHealthModal } from '../../SourceHealthModal'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { SourceEditor } from './SourceEditor'
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'

type StatusFilter = 'all' | 'enabled' | 'disabled' | 'login'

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
  const [sources, setSources] = useState<SourceSummary[]>([])
  const [groupSummaries, setGroupSummaries] = useState<SourceGroupSummary[]>([])
  const [query, setQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [notice, setNotice] = useState('')
  const [importing, setImporting] = useState(false)
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [listCollapsed, setListCollapsed] = useState(false)
  const [editorDirty, setEditorDirty] = useState(false)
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
      setNotice(error instanceof Error ? error.message : '无法载入书源')
      return []
    }
  }, [onSelect, onSourcesChange, query])

  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 180)
    return () => window.clearTimeout(timer)
  }, [load])

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of sources) {
      if (s.group && s.group.trim()) set.add(s.group.trim())
    }
    return Array.from(set).sort()
  }, [sources])

  const counts = useMemo(() => {
    let enabled = 0
    let disabled = 0
    let login = 0
    for (const s of sources) {
      if (s.enabled) enabled += 1
      else disabled += 1
      if (s.hasLogin) login += 1
    }
    return { all: sources.length, enabled, disabled, login }
  }, [sources])

  const filteredSources = useMemo(() => {
    return sources.filter(source => {
      if (statusFilter === 'enabled' && !source.enabled) return false
      if (statusFilter === 'disabled' && source.enabled) return false
      if (statusFilter === 'login' && !source.hasLogin) return false

      if (groupFilter) {
        const normalizedGroup = source.group?.trim() ?? ''
        if (groupFilter === UNGROUPED_SOURCE_GROUP && normalizedGroup) return false
        if (groupFilter !== UNGROUPED_SOURCE_GROUP && normalizedGroup !== groupFilter) return false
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

  const confirmDiscardIfDirty = async () => {
    if (!editorDirty) return true
    return confirmDialog({
      title: '放弃未保存修改',
      message: '当前书源有未保存的修改，确定放弃吗？',
      confirmLabel: '放弃',
      tone: 'danger',
    })
  }

  const handleSelectSource = async (source: SourceSummary) => {
    if (!isCreating && selected?.id === source.id) return
    if (!(await confirmDiscardIfDirty())) return
    setIsCreating(false)
    onSelect(source)
  }

  const handleStartCreate = async () => {
    if (isCreating) return
    if (!(await confirmDiscardIfDirty())) return
    setIsBatchMode(false)
    setSelectedIds(new Set())
    onSelect(null)
    setIsCreating(true)
  }

  const handleBackToList = async () => {
    if (!(await confirmDiscardIfDirty())) return
    setIsCreating(false)
    onSelect(null)
  }

  const handleInlineToggle = async (source: SourceSummary, nextEnabled: boolean) => {
    if (togglingIds.has(source.id)) return
    setTogglingIds(prev => new Set(prev).add(source.id))
    setSources(prev => prev.map(item => (item.id === source.id ? { ...item, enabled: nextEnabled } : item)))
    if (selected?.id === source.id) {
      onSelect({ ...selected, enabled: nextEnabled })
    }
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

  const handleSelectAll = () => setSelectedIds(new Set(filteredSources.map(s => s.id)))
  const handleClearAll = () => setSelectedIds(new Set())
  const handleInvertSelection = () => setSelectedIds(prev => new Set(filteredSources.filter(s => !prev.has(s.id)).map(s => s.id)))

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
      if (selected && selectedIds.has(selected.id)) onSelect(null)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败')
    } finally {
      setBusyBatch(false)
    }
  }

  const handleBatchExport = async () => {
    if (selectedIds.size === 0) return
    setBusyBatch(true)
    try {
      const exportStrings = await api.exportSources(Array.from(selectedIds))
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
      toast.success(`已成功导出 ${parsedList.length} 个书源`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出失败')
    } finally {
      setBusyBatch(false)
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
      setNotice(`导入失败：${message}`)
    } finally {
      setImporting(false)
    }
  }

  const handleCreated = async (created: SourceRecord) => {
    setIsCreating(false)
    await load(created.id)
  }

  const handleDeleted = async () => {
    setIsCreating(false)
    onSelect(null)
    await load()
  }

  const showMobileEditor = Boolean((selected || isCreating) && !isBatchMode)

  return (
    <div className="m3-stack" style={{ gap: 16, paddingBottom: isBatchMode ? 88 : 0 }}>
      <div className="m3-page-toolbar">
        <div className="m3-row-wrap">
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">{counts.enabled}/{counts.all} 启用</M3eBadge>
          {allGroups.length > 0 && (
            <M3eBadge className="m3-tag m3-tag-tonal m3-tag-neutral">{allGroups.length} 分组</M3eBadge>
          )}
        </div>

        <div className="m3-row-wrap">
          <M3eButton
            variant="filled"
            size="small"
            type="button"
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented) return
              handleStartCreate?.()
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="add" />}
            </span>
            新建
          </M3eButton>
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
          <M3eButton
            variant="tonal"
            size="small"
            type="button"
            loading={importing}
            className="m3-btn m3-btn-sm"
            onKeyDown={openMenuOnArrowDown}
          >
            <M3eLoadingIndicator slot="loading-indicator" />
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="upload" />}
            </span>
            导入
            <span slot="trailing-icon" className="m3-slot-icon m3-btn-end-icon">
              {<M3eIcon variant="rounded" name="keyboard_arrow_down" />}
            </span>
            <M3eMenuTrigger htmlFor={menuId} />
          </M3eButton>
          <M3eMenu id={menuId} positionX="before" positionY="below">
            {(
              [
                {
                  key: 'json',
                  label: '导入 JSON 文件',
                  icon: <M3eIcon variant="rounded" name="upload" />,
                  onClick: () => importFileInputRef.current?.click(),
                },
                {
                  key: 'net',
                  label: '网络 URL 导入',
                  icon: <M3eIcon variant="rounded" name="cloud_download" />,
                  onClick: () => setShowNetworkImport(true),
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
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            data-tone="neutral"
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented) return
              setShowHealthModal(true)
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="monitor_heart" />}
            </span>
            体检
          </M3eButton>
          <M3eButton
            variant={isBatchMode ? 'filled' : 'outlined'}
            size="small"
            type="button"
            data-tone={isBatchMode ? 'primary' : 'neutral'}
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented) return
              setIsBatchMode(prev => !prev)
              setSelectedIds(new Set())
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="format_list_bulleted" />}
            </span>
            {isBatchMode ? '完成' : '批量'}
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            data-tone="neutral"
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented) return
              setShowGroupManager(true)
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="folder" />}
            </span>
            分组
          </M3eButton>
        </div>
      </div>

      <div
        className="m3-sources-layout"
        data-editor-open={showMobileEditor ? 'true' : undefined}
        data-list-collapsed={listCollapsed ? 'true' : undefined}
      >
        <M3eCard variant="outlined" className="m3-card m3-sources-list-pane">
          <div slot="content" className="m3-stack m3-gap-2-5">
            <M3eSearchBar
              className="m3-filter-search"
              clearable
              clearLabel="清空"
              onClear={() => setQuery('')}
            >
              <M3eIcon slot="leading" variant="rounded" name="search" />
              <input
                slot="input"
                type="search"
                aria-label="搜索书源名称、域名或分组"
                placeholder="搜索书源"
                value={query}
                autoComplete="off"
                onChange={event => setQuery(event.currentTarget.value)}
              />
            </M3eSearchBar>

            <div role="group" className="m3-chip-set-inline" aria-label="按状态筛选书源">
              {[
                {
                  key: 'all',
                  label: `全部 (${counts.all})`,
                  selected: statusFilter === 'all',
                  onClick: () => setStatusFilter('all'),
                },
                {
                  key: 'enabled',
                  label: `启用 (${counts.enabled})`,
                  selected: statusFilter === 'enabled',
                  onClick: () => setStatusFilter('enabled'),
                },
                {
                  key: 'disabled',
                  label: `停用 (${counts.disabled})`,
                  selected: statusFilter === 'disabled',
                  onClick: () => setStatusFilter('disabled'),
                },
                ...(counts.login > 0
                  ? [
                      {
                        key: 'login',
                        label: `登录 (${counts.login})`,
                        selected: statusFilter === 'login',
                        onClick: () => setStatusFilter('login'),
                      },
                    ]
                  : []),
              ].map(item => (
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

            {allGroups.length > 0 && (
              <M3eDropdown
                label="分组"
                value={encodeDropdownValue(groupFilter)}
                aria-label="按分组筛选书源"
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
                    ...allGroups.map(g => ({
                      value: g,
                      label: `${g} (${sources.filter(s => (s.group?.trim() ?? '') === g).length})`,
                    })),
                    {
                      value: UNGROUPED_SOURCE_GROUP,
                      label: `未分组 (${sources.filter(s => !s.group?.trim()).length})`,
                    },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
            )}

            {notice && (
              <M3eCallout variant="error" role="alert">
                {notice}
              </M3eCallout>
            )}

            <div className="m3-sources-list-scroll">
              <M3eList variant="segmented">
                {filteredSources.map(source => {
                  const isChecked = selectedIds.has(source.id)
                  const isCurrent = !isCreating && selected?.id === source.id
                  const isToggling = togglingIds.has(source.id)
                  return (
                    <M3eListItem key={source.id}>
                      {isBatchMode && (
                        <M3eCheckbox
                          slot="leading"
                          checked={isChecked}
                          onBeforeInput={event => event.preventDefault()}
                          aria-label={`选择书源 ${source.name}`}
                          onClick={event => {
                            if (!event.defaultPrevented) toggleSelect(source.id)
                          }}
                        />
                      )}
                      <M3eButton
                        type="button"
                        variant={isChecked || isCurrent ? 'tonal' : 'text'}
                        aria-pressed={isBatchMode ? isChecked : undefined}
                        aria-current={!isBatchMode && isCurrent ? 'true' : undefined}
                        size="medium"
                        aria-label={source.name}
                        onClick={event => {
                          if (event.defaultPrevented) return
                          isBatchMode ? toggleSelect(source.id) : handleSelectSource(source)
                        }}
                      >
                        <span className="m3-source-row-label">
                          <span className="m3-truncate m3-block">{source.name}</span>
                          <span className="m3-truncate m3-block m3-body-xs m3-muted">{source.group || source.url}</span>
                        </span>
                      </M3eButton>
                      <span slot="trailing" className="m3-row m3-gap-1-5">
                        {source.hasLogin && (
                          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">登录</M3eBadge>
                        )}
                        {!isBatchMode && (
                          <M3eSwitch
                            checked={source.enabled}
                            onBeforeInput={event => event.preventDefault()}
                            disabled={isToggling}
                            aria-label={`启用书源 ${source.name}`}
                            onClick={event => {
                              if (!event.defaultPrevented && !isToggling) {
                                void handleInlineToggle(source, !source.enabled)
                              }
                            }}
                          />
                        )}
                      </span>
                    </M3eListItem>
                  )
                })}
                {filteredSources.length === 0 && (
                  <div className="m3-muted m3-body-sm" style={{ padding: '24px 12px', textAlign: 'center' }}>
                    无匹配书源
                  </div>
                )}
              </M3eList>
            </div>
          </div>
        </M3eCard>

        <div className="m3-sources-editor-pane">
          <SourceEditor
            key={isCreating ? '__create__' : (selected?.id ?? 'none')}
            selected={selected}
            isCreating={isCreating}
            listCollapsed={listCollapsed}
            onToggleListCollapsed={() => setListCollapsed(v => !v)}
            onSaved={() => void load()}
            onCreated={created => void handleCreated(created)}
            onDeleted={() => void handleDeleted()}
            onOpenLogin={source => setLoginModalSource(source)}
            onBack={handleBackToList}
            onDirtyChange={setEditorDirty}
          />
        </div>
      </div>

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
            <M3eBadge className="m3-tag m3-tag-filled m3-tag-primary">已选 {selectedIds.size} / {filteredSources.length}</M3eBadge>
            <M3eButton
              variant="text"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented) return
                handleSelectAll?.()
              }}
            >
              全选
            </M3eButton>
            <M3eButton
              variant="text"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented) return
                handleClearAll?.()
              }}
            >
              全不选
            </M3eButton>
            <M3eButton
              variant="text"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented) return
                handleInvertSelection?.()
              }}
            >
              反选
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
                void handleBatchEnable()
              }}
            >
              批量启用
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
                void handleBatchDisable()
              }}
            >
              批量停用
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
                void handleBatchExport()
              }}
            >
              导出选中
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
                void handleBatchDelete()
              }}
            >
              批量删除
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
