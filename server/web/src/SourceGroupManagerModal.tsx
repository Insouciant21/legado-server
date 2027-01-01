import { M3eAvatar } from '@m3e/react/avatar'
import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eListOption, M3eSelectionList } from '@m3e/react/list'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDivider } from '@m3e/react/divider'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { api, SourceGroupSummary, UNGROUPED_SOURCE_GROUP } from './api'
import { confirmDialog } from './ConfirmDialog'
import { i18n } from './i18n'
import './icons'
import { toast } from './Toast'

export const NEW_GROUP_OPTION = '__new__'

export function resolveTargetGroup(target: string, newGroupName: string): string | null {
  const name = (target === NEW_GROUP_OPTION ? newGroupName : target).trim()
  if (!name || name.toLowerCase() === UNGROUPED_SOURCE_GROUP.toLowerCase()) return null
  return name
}

export function groupDeleteConfirmMessage(
  group: SourceGroupSummary,
  t: (key: string, options?: any) => string = (k, opt) => String(i18n.t(k, opt as any)),
): string {
  return t('source.deleteGroupConfirm', {
    name: group.name,
    count: group.sourceCount,
    defaultValue: `删除分组「${group.name}」？\n组内 ${group.sourceCount} 个书源不会被删除，只会变成「未分组」。`,
  })
}

export function groupInitial(name: string): string {
  const trimmed = name.trim()
  return trimmed ? (Array.from(trimmed)[0]?.toUpperCase() ?? '') : ''
}

type GroupItem = { id: string; name: string; url: string; group?: string | null; enabled: boolean }

interface SourceGroupManagerModalProps {
  mode?: 'book' | 'rss'
  groups: SourceGroupSummary[]
  onChanged: () => void | Promise<void>
  onClose: () => void
}

export function SourceGroupManagerModal({ mode = 'book', groups, onChanged, onClose }: SourceGroupManagerModalProps) {
  const { t } = useTranslation()
  const isRss = mode === 'rss'
  const itemLabel = isRss ? '订阅源' : '书源'
  const [localGroups, setLocalGroups] = useState<SourceGroupSummary[]>(groups)
  const [sources, setSources] = useState<GroupItem[]>([])
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [target, setTarget] = useState('')
  const [newGroupName, setNewGroupName] = useState('')
  const [editingGroup, setEditingGroup] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    if (isRss) {
      const [nextGroups, nextSources] = await Promise.all([api.rssSourceGroups(), api.rssSources()])
      setLocalGroups(nextGroups)
      setSources(nextSources.map(s => ({ id: s.id, name: s.sourceName, url: s.sourceUrl, group: s.group, enabled: s.enabled })))
    } else {
      const [nextGroups, nextSources] = await Promise.all([api.sourceGroups(), api.sources()])
      setLocalGroups(nextGroups)
      setSources(nextSources.map(s => ({ id: s.id, name: s.name, url: s.url, group: s.group, enabled: s.enabled })))
    }
  }, [isRss])

  useEffect(() => {
    void reload().catch(error => toast.error(error instanceof Error ? error.message : t('source.loadGroupsFailed', '无法载入分组信息')))
  }, [reload, t])

  const visibleSources = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matched = q
      ? sources.filter(source =>
          source.name.toLowerCase().includes(q)
          || source.url.toLowerCase().includes(q)
          || (source.group ?? '').toLowerCase().includes(q))
      : sources
    return [...matched].sort((a, b) => {
      const aGrouped = a.group ? 1 : 0
      const bGrouped = b.group ? 1 : 0
      if (aGrouped !== bGrouped) return aGrouped - bGrouped
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })
  }, [sources, query])

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectAllVisible = () => setSelectedIds(new Set(visibleSources.map(source => source.id)))
  const clearSelection = () => setSelectedIds(new Set())
  const invertSelection = () => setSelectedIds(prev => new Set(visibleSources.filter(s => !prev.has(s.id)).map(s => s.id)))

  const applyGroup = async (group: string | null) => {
    if (selectedIds.size === 0) {
      toast.info(`请先勾选要归类的${itemLabel}`)
      return
    }
    setBusy(true)
    try {
      const resp = isRss
        ? await api.batchRssSources({ action: 'set_group', ids: Array.from(selectedIds), group: group ?? undefined })
        : await api.batchSources('set_group', Array.from(selectedIds), group ?? undefined)
      toast.success(`已更新 ${resp.affected} 个${itemLabel}的分组`)
      setSelectedIds(new Set())
      if (target === NEW_GROUP_OPTION && group) setTarget(group)
      setNewGroupName('')
      await reload()
      await onChanged()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '修改分组失败')
    } finally {
      setBusy(false)
    }
  }

  const handleAddToGroup = () => {
    const rawName = (target === NEW_GROUP_OPTION ? newGroupName : target).trim()
    if (rawName.toLowerCase() === UNGROUPED_SOURCE_GROUP.toLowerCase()) {
      toast.error(`不能使用系统保留字「${UNGROUPED_SOURCE_GROUP}」作为分组名称`)
      return
    }
    const group = resolveTargetGroup(target, newGroupName)
    if (!group) {
      toast.info('请选择目标分组，或填写新分组名称')
      return
    }
    void applyGroup(group)
  }

  const handleRename = async (group: SourceGroupSummary) => {
    const next = editingName.trim()
    if (!next || next === group.name) {
      setEditingGroup(null)
      return
    }
    if (next.toLowerCase() === UNGROUPED_SOURCE_GROUP.toLowerCase()) {
      toast.error(`不能使用系统保留字「${UNGROUPED_SOURCE_GROUP}」作为分组名称`)
      return
    }
    setBusy(true)
    try {
      const resp = isRss
        ? await api.renameRssSourceGroup(group.name, next)
        : await api.renameSourceGroup(group.name, next)
      toast.success(resp.message)
      if (target === group.name) setTarget(next)
      setEditingGroup(null)
      await reload()
      await onChanged()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '重命名分组失败')
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (group: SourceGroupSummary) => {
    const confirmed = await confirmDialog({
      title: '删除分组',
      message: groupDeleteConfirmMessage(group, t),
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusy(true)
    try {
      const resp = isRss
        ? await api.deleteRssSourceGroup(group.name)
        : await api.clearSourceGroup(group.name)
      toast.success(resp.message)
      if (target === group.name) setTarget('')
      await reload()
      await onChanged()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除分组失败')
    } finally {
      setBusy(false)
    }
  }

  const ungroupedCount = sources.filter(source => !source.group).length

  return (
    <M3eDialog open className="m3-dialog m3-dialog-xl  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between m3-wrap m3-gap-2">
            <span>{t('source.groupManage', '书源分组')}</span>
            <div className="m3-row m3-gap-1-5">
              <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">{localGroups.length} 分组</M3eBadge>
              <M3eBadge className="m3-tag m3-tag-tonal m3-tag-neutral">{sources.length} 书源</M3eBadge>
              {ungroupedCount > 0 && (
                <M3eBadge className="m3-tag m3-tag-tonal m3-tag-warning">{ungroupedCount} 未分组</M3eBadge>
              )}
              <M3eIconButton
                variant="standard"
                size="extra-small"
                aria-label="关闭"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onClose?.()
                }}
              >
                <M3eIcon variant="rounded" name="close" />
              </M3eIconButton>
            </div>
          </div>
        }
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack m3-gap-4">
          <div className="m3-stack m3-gap-2">
            <div className="m3-row m3-gap-1-5">
              <M3eIcon variant="rounded" name="folder" />
              <span className="m3-title-sm">已有分组</span>
            </div>

            {localGroups.length === 0 ? (
              <M3eCard variant="outlined" className="m3-card">
                <div slot="content" className="m3-body-sm m3-muted" style={{ textAlign: 'center' }}>
                  暂无分组
                </div>
              </M3eCard>
            ) : (
              <div className="m3-stack m3-gap-1-5">
                {localGroups.map(group => (
                  <M3eCard
                    key={group.name}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                  >
                    <div slot="content" className="m3-card-body">
                      {editingGroup === group.name ? (
                        <div className="m3-row">
                          <M3eAvatar aria-hidden="true">
                            {groupInitial(group.name)}
                          </M3eAvatar>
                          <M3eTextField
                            type="text"
                            value={editingName}
                            hideSubscript="always"
                            onInput={event =>
                              setEditingName?.((event.currentTarget as M3eTextFieldElement).value)
                            }
                            onKeyDown={e => {
                              if (e.defaultPrevented) return
                              if (e.key === 'Enter') void handleRename(group)
                              if (e.key === 'Escape') setEditingGroup(null)
                            }}
                            ref={(el: any) => {
                              if (el && Boolean(true)) {
                                window.setTimeout(() => {
                                  el.focus?.()
                                }, 60)
                              }
                            }}
                            className="m3-text-field"
                            style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1 })}
                          ></M3eTextField>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            disabled={busy}
                            title="保存"
                            aria-label="保存"
                            data-tone="primary"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented || busy) return
                              void handleRename(group)
                            }}
                          >
                            <M3eIcon variant="rounded" name="check" />
                          </M3eIconButton>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="取消"
                            aria-label="取消"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              setEditingGroup(null)
                            }}
                          >
                            <M3eIcon variant="rounded" name="close" />
                          </M3eIconButton>
                        </div>
                      ) : (
                        <div className="m3-between">
                          <div className="m3-row m3-gap-2-5">
                            <M3eAvatar aria-hidden="true">
                              {groupInitial(group.name)}
                            </M3eAvatar>
                            <span className="m3-title-sm m3-truncate">{group.name}</span>
                            <M3eBadge className="m3-tag m3-tag-tonal m3-tag-neutral">{group.sourceCount} 个</M3eBadge>
                            <M3eBadge className="m3-tag m3-tag-tonal m3-tag-success">启用 {group.enabledCount}</M3eBadge>
                          </div>
                          <div className="m3-row m3-gap-0-5">
                            <M3eIconButton
                              variant="standard"
                              size="extra-small"
                              disabled={busy}
                              title="重命名"
                              aria-label="重命名"
                              className="m3-icon-btn m3-icon-btn-sm"
                              onClick={e => {
                                if (e.defaultPrevented || busy) return
                                setEditingGroup(group.name)
                                setEditingName(group.name)
                              }}
                            >
                              <M3eIcon variant="rounded" name="edit" />
                            </M3eIconButton>
                            <M3eIconButton
                              variant="standard"
                              size="extra-small"
                              disabled={busy}
                              title="删除分组"
                              aria-label="删除分组"
                              data-tone="danger"
                              className="m3-icon-btn m3-icon-btn-sm"
                              onClick={e => {
                                if (e.defaultPrevented || busy) return
                                void handleDelete(group)
                              }}
                            >
                              <M3eIcon variant="rounded" name="delete" />
                            </M3eIconButton>
                          </div>
                        </div>
                      )}
                    </div>
                  </M3eCard>
                ))}
              </div>
            )}
          </div>

          <M3eDivider vertical={false} />

          <div className="m3-stack m3-gap-2-5">
            <div className="m3-row m3-gap-1-5">
              <M3eIcon variant="rounded" name="format_list_bulleted" />
              <span className="m3-title-sm">归类书源</span>
            </div>

            <div className="m3-row-wrap m3-gap-2-5">
              <M3eDropdown floatLabel="always"
                label="目标分组"
                value={target}
                aria-label="目标分组"
                hideSubscript="always"
                className="m3-select-inner"
                style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
                  minWidth: 180,
                  flex: 1,
                })}
                onChange={e => {
                  const value = (e.currentTarget as M3eDropdownElement).value
                  const nextValue = typeof value === 'string' ? value : ''
                  if (nextValue !== target) {
                    setTarget(nextValue)
                  }
                }}
              >
                {(
                  [
                    ...localGroups.map(group => ({ value: group.name, label: group.name })),
                    { value: NEW_GROUP_OPTION, label: '+ 新建分组…' },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
              {target === NEW_GROUP_OPTION && (
                <M3eTextField
                  type="text"
                  value={newGroupName}
                  label="新分组名称"
                  placeholder="新分组名称"
                  hideSubscript="always"
                  onInput={event => setNewGroupName?.((event.currentTarget as M3eTextFieldElement).value)}
                  className="m3-text-field"
                  style={Object.assign({ width: '100%' } as CSSProperties, { minWidth: 160, flex: 1 })}
                ></M3eTextField>
              )}
              <div className="m3-row">
                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  disabled={busy}
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || busy) return
                    handleAddToGroup?.()
                  }}
                >
                  加入分组
                </M3eButton>
                <M3eButton
                  variant="outlined"
                  size="small"
                  type="button"
                  disabled={busy}
                  data-tone="neutral"
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || busy) return
                    void applyGroup(null)
                  }}
                >
                  移出分组
                </M3eButton>
              </div>
            </div>

            <div className="m3-between m3-wrap m3-gap-2">
              <M3eTextField
                type="text"
                value={query}
                placeholder="筛选书源（名称 / 地址 / 分组）"
                hideSubscript="always"
                clearable
                onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field"
                style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1, minWidth: 200 })}
              >
                <span slot="prefix" className="m3-field-prefix-icon">
                  {<M3eIcon variant="rounded" name="search" />}
                </span>
              </M3eTextField>
              <div className="m3-row-wrap m3-gap-1">
                <span className="m3-body-xs m3-muted">
                  已选 {selectedIds.size} / {visibleSources.length}
                </span>
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    selectAllVisible?.()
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
                    clearSelection?.()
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
                    invertSelection?.()
                  }}
                >
                  反选
                </M3eButton>
              </div>
            </div>

            <div style={{ maxHeight: 280, overflowY: 'auto' }}>
              <M3eSelectionList variant="segmented" multi aria-label="分组书源">
                {visibleSources.map(source => {
                  const checked = selectedIds.has(source.id)
                  return (
                    <M3eListOption
                      key={source.id}
                      value={source.id}
                      selected={checked}
                      onBeforeInput={event => {
                        event.preventDefault()
                        toggleSelect(source.id)
                      }}
                    >
                      <span className="m3-truncate m3-block">{source.name}</span>
                      <span slot="supporting-text">
                        {source.group || '未分组'}{source.enabled ? '' : ' · 已停用'}
                      </span>
                    </M3eListOption>
                  )
                })}
                {visibleSources.length === 0 && (
                  <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '20px 0' }}>
                    没有匹配的书源
                  </div>
                )}
              </M3eSelectionList>
            </div>
          </div>
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <span className="m3-body-xs m3-muted" style={{ marginRight: 'auto' }}>
              {selectedIds.size > 0 ? `已选 ${selectedIds.size} 个` : ''}
            </span>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              {t('common.done', '完成')}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
