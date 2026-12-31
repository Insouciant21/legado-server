import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { api, type RssStarRecord, type SourceGroupSummary } from '../../api'
import { confirmDialog, promptDialog } from '../../ConfirmDialog'
import { Icon } from '../../icons'
import { toast } from '../../Toast'

import { RssReaderModal } from './RssReaderModal'

type Props = {
  onClose: () => void
  onChanged?: () => void
}

function formatTime(ms: number): string {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleString('zh-CN')
  } catch {
    return ''
  }
}

export function RssStarsModal({ onClose, onChanged }: Props) {
  const [stars, setStars] = useState<RssStarRecord[]>([])
  const [groups, setGroups] = useState<SourceGroupSummary[]>([])
  const [activeGroup, setActiveGroup] = useState('')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [readingStar, setReadingStar] = useState<RssStarRecord | null>(null)
  const [editingStar, setEditingStar] = useState<RssStarRecord | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editGroup, setEditGroup] = useState('')

  const load = useCallback(async (groupFilter = activeGroup) => {
    setLoading(true)
    try {
      const [starList, groupList] = await Promise.all([
        api.rssStars(groupFilter ? { group: groupFilter } : undefined),
        api.rssStarGroups(),
      ])
      setStars(starList)
      setGroups(groupList)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载订阅收藏失败')
    } finally {
      setLoading(false)
    }
  }, [activeGroup])

  useEffect(() => {
    void load(activeGroup)
  }, [activeGroup, load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return stars
    return stars.filter(item =>
      item.title.toLowerCase().includes(q)
      || (item.sourceName ?? item.origin).toLowerCase().includes(q)
      || item.sort.toLowerCase().includes(q),
    )
  }, [query, stars])

  const handleDelete = async (star: RssStarRecord) => {
    try {
      await api.deleteRssStar(star.id)
      toast.success('已删除收藏')
      await load()
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除收藏失败')
    }
  }

  const handleClearAll = async () => {
    const confirmed = await confirmDialog({
      title: '清空全部收藏',
      message: '确定清空全部订阅收藏吗？此操作不可撤销。',
      confirmLabel: '清空',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.clearRssStars()
      toast.success('收藏已清空')
      setActiveGroup('')
      await load('')
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '清空失败')
    }
  }

  const handleRenameGroup = async (groupName: string) => {
    const raw = await promptDialog({
      title: '重命名收藏分组',
      message: `重命名收藏分组「${groupName}」为：`,
      label: '新分组名称',
      defaultValue: groupName,
      confirmLabel: '重命名',
    })
    const next = raw?.trim()
    if (!next || next === groupName) return
    try {
      await api.renameRssStarGroup(groupName, next)
      toast.success('分组已重命名')
      if (activeGroup === groupName) setActiveGroup(next)
      await load(activeGroup === groupName ? next : activeGroup)
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重命名分组失败')
    }
  }

  const handleDeleteGroup = async (groupName: string) => {
    const confirmed = await confirmDialog({
      title: '删除收藏分组',
      message: `删除收藏分组「${groupName}」下的所有收藏文章吗？`,
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.deleteRssStarGroup(groupName)
      toast.success(`已删除分组「${groupName}」`)
      if (activeGroup === groupName) setActiveGroup('')
      await load('')
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除分组失败')
    }
  }

  const handleSaveEdit = async () => {
    if (!editingStar) return
    try {
      await api.updateRssStar(editingStar.id, {
        title: editTitle.trim() || editingStar.title,
        group: editGroup.trim() || '默认分组',
      })
      toast.success('已更新收藏')
      setEditingStar(null)
      await load()
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新收藏失败')
    }
  }

  return (
    <>
      <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between m3-wrap m3-gap-2">
              <div className="m3-row">
                <Icon name="star" size={18} />
                <span>订阅收藏夹</span>
                <span className="m3-tag m3-tag-tonal m3-tag-primary">
                  <span className="m3-tag-label">{stars.length}</span>
                </span>
              </div>
              <div className="m3-row m3-gap-1-5">
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  type="button"
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    window.location.href = api.rssStarsExportUrl()
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="download" size={14} />}
                  </span>
                  导出 rssStar.json
                </M3eButton>
                {stars.length > 0 && (
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="danger"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      void handleClearAll()
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="trash" size={14} />}
                    </span>
                    清空
                  </M3eButton>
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
                  <Icon name="close" size={18} />
                </M3eIconButton>
              </div>
            </div>
          }
        </div>
        <div className="m3-dialog-body">
          <div className="m3-stack">
            <M3eTextField
              type="text"
              value={query}
              placeholder="搜索收藏标题、来源或分类…"
              clearable
              onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={{ width: '100%' } as CSSProperties}
            >
              <span slot="prefix" className="m3-field-prefix-icon">
                {<Icon name="search" size={16} />}
              </span>
            </M3eTextField>

            <div role="group" className="m3-chip-set-inline" aria-label="收藏分组筛选">
              {[
                {
                  key: '__all__',
                  label: '全部分组',
                  selected: activeGroup === '',
                  onClick: () => setActiveGroup(''),
                },
                ...groups.map(group => ({
                  key: group.name,
                  label: `${group.name} (${group.sourceCount})`,
                  selected: activeGroup === group.name,
                  onClick: () => setActiveGroup(group.name),
                })),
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

            {activeGroup && (
              <div className="m3-row">
                <span className="m3-body-xs m3-muted">当前分组：{activeGroup}</span>
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    void handleRenameGroup(activeGroup)
                  }}
                >
                  重命名分组
                </M3eButton>
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  data-tone="danger"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    void handleDeleteGroup(activeGroup)
                  }}
                >
                  删除该组收藏
                </M3eButton>
              </div>
            )}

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
                    <div className="m3-empty-icon">{<Icon name="star" size={28} />}</div>
                    <div className="m3-empty-title">
                      {
                        <div className="m3-stack m3-gap-1">
                          <span>暂无订阅收藏</span>
                          <span className="m3-body-xs m3-muted">
                            在订阅文章阅读器点击“加入收藏”后，会保存在这里，并支持 Android rssStar.json
                            备份导出。
                          </span>
                        </div>
                      }
                    </div>
                  </div>
                </div>
              </M3eCard>
            ) : (
              <div className="m3-stack" style={{ gap: 8, maxHeight: '52vh', overflowY: 'auto' }}>
                {filtered.map(star => (
                  <M3eCard
                    key={star.id}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                    style={{ '--legado-card-padding': '12px' } as CSSProperties}
                  >
                    <div className="m3-card-body">
                      <div className="m3-between" style={{ gap: 10, alignItems: 'flex-start' }}>
                        <div
                          className="m3-stack"
                          style={{ gap: 4, flex: 1, minWidth: 0, cursor: 'pointer' }}
                          onClick={() => setReadingStar(star)}
                        >
                          <div className="m3-title-sm" style={{ wordBreak: 'break-word' }}>
                            {star.title}
                          </div>
                          <div className="m3-row-wrap m3-body-xs m3-muted">
                            <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                              <span className="m3-tag-label">{star.group}</span>
                            </span>
                            <span>{star.sourceName || star.origin}</span>
                            {star.pubDate && <span>{star.pubDate}</span>}
                            {star.starTime > 0 && <span>收藏于 {formatTime(star.starTime)}</span>}
                          </div>
                        </div>
                        <div className="m3-row" style={{ gap: 4, flexShrink: 0 }}>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="编辑收藏"
                            aria-label="编辑收藏"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              setEditingStar(star)
                              setEditTitle(star.title)
                              setEditGroup(star.group)
                            }}
                          >
                            <Icon name="edit" size={16} />
                          </M3eIconButton>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="删除收藏"
                            aria-label="删除收藏"
                            data-tone="danger"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              void handleDelete(star)
                            }}
                          >
                            <Icon name="trash" size={16} />
                          </M3eIconButton>
                        </div>
                      </div>
                    </div>
                  </M3eCard>
                ))}
              </div>
            )}
          </div>
        </div>
        <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
          {
            <M3eButton
              variant="outlined"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              关闭
            </M3eButton>
          }
        </div>
      </M3eDialog>

      {editingStar && (
        <M3eDialog open className="m3-dialog m3-dialog-sm  " onClosed={() => setEditingStar(null)}>
          <div slot="header" className="m3-dialog-header-slot">
            {'编辑收藏条目'}
          </div>
          <div className="m3-dialog-body">
            <div className="m3-stack">
              <M3eTextField
                type="text"
                value={editTitle}
                label="标题"
                onInput={event => setEditTitle?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>
              <M3eTextField
                type="text"
                value={editGroup}
                label="分组"
                onInput={event => setEditGroup?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>
            </div>
          </div>
          <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
            {
              <>
                <M3eButton
                  variant="outlined"
                  size="small"
                  type="button"
                  data-tone="neutral"
                  className="m3-btn"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    setEditingStar(null)
                  }}
                >
                  取消
                </M3eButton>
                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  className="m3-btn"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    void handleSaveEdit()
                  }}
                >
                  保存
                </M3eButton>
              </>
            }
          </div>
        </M3eDialog>
      )}

      {readingStar && (
        <RssReaderModal
          sourceId={readingStar.sourceId ?? ''}
          starId={readingStar.id}
          titleHint={readingStar.title}
          onClose={() => setReadingStar(null)}
          onStarChanged={() => {
            void load()
            onChanged?.()
          }}
        />
      )}
    </>
  )
}
