import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { api, type RssReadHistoryItem } from '../../api'
import { confirmDialog } from '../../ConfirmDialog'
import { Icon } from '../../icons'
import { toast } from '../../Toast'

export type RssHistoryChange =
  | { type: 'deleted'; record: string }
  | { type: 'cleared' }

type Props = {
  onClose: () => void
  onChanged?: (change: RssHistoryChange) => void
}

function formatTime(ms: number): string {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleString('zh-CN')
  } catch {
    return ''
  }
}

export function RssHistoryModal({ onClose, onChanged }: Props) {
  const [items, setItems] = useState<RssReadHistoryItem[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setItems(await api.rssHistory())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载阅读历史失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter(item =>
      item.title.toLowerCase().includes(q)
      || (item.sourceName ?? item.origin).toLowerCase().includes(q)
      || item.record.toLowerCase().includes(q),
    )
  }, [items, query])

  const handleDeleteOne = async (item: RssReadHistoryItem) => {
    try {
      await api.deleteRssHistoryItem(item.id)
      setItems(prev => prev.filter(x => x.id !== item.id))
      onChanged?.({ type: 'deleted', record: item.record })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除历史记录失败')
    }
  }

  const handleClear = async () => {
    const confirmed = await confirmDialog({
      title: '清空阅读历史',
      message: '确定清空全部订阅阅读历史吗？文章已读标记将同步清除。',
      confirmLabel: '清空',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.clearRssHistory()
      setItems([])
      toast.success('已清空阅读历史')
      onChanged?.({ type: 'cleared' })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '清空历史失败')
    }
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between m3-wrap m3-gap-2">
            <div className="m3-row">
              <Icon name="history" size={18} />
              <span>订阅阅读历史</span>
              <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                <span className="m3-tag-label">{items.length}</span>
              </span>
            </div>
            <div className="m3-row m3-gap-1-5">
              {items.length > 0 && (
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  type="button"
                  data-tone="danger"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    void handleClear()
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="trash" size={14} />}
                  </span>
                  全部清空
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
            placeholder="搜索已读标题、订阅源或链接…"
            clearable
            onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
            className="m3-text-field"
            style={{ width: '100%' } as CSSProperties}
          >
            <span slot="prefix" className="m3-field-prefix-icon">
              {<Icon name="search" size={16} />}
            </span>
          </M3eTextField>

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
                  <div className="m3-empty-icon">{<Icon name="history" size={28} />}</div>
                  <div className="m3-empty-title">
                    {
                      <div className="m3-stack m3-gap-1">
                        <span>暂无阅读记录</span>
                        <span className="m3-body-xs m3-muted">
                          已读文章按全局链接去重记录，跨订阅源同步已读状态。
                        </span>
                      </div>
                    }
                  </div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <div className="m3-stack" style={{ gap: 8, maxHeight: '52vh', overflowY: 'auto' }}>
              {filtered.map(item => {
                const safeUrl = /^https?:\/\//i.test(item.record) ? item.record : null
                return (
                  <M3eCard
                    key={item.id}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                    style={{ '--legado-card-padding': '12px' } as CSSProperties}
                  >
                    <div className="m3-card-body">
                      <div className="m3-between" style={{ gap: 10, alignItems: 'flex-start' }}>
                        <div className="m3-stack" style={{ gap: 4, flex: 1, minWidth: 0 }}>
                          <div className="m3-title-sm" style={{ wordBreak: 'break-word' }}>
                            {item.title}
                          </div>
                          <div className="m3-row-wrap m3-body-xs m3-muted">
                            <span>{item.sourceName || item.origin}</span>
                            {item.sort && (
                              <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                                <span className="m3-tag-label">{item.sort}</span>
                              </span>
                            )}
                            {item.readTime > 0 && <span>{formatTime(item.readTime)}</span>}
                          </div>
                        </div>
                        <div className="m3-row" style={{ gap: 4, flexShrink: 0 }}>
                          {safeUrl && (
                            <M3eIconButton
                              variant="standard"
                              size="extra-small"
                              title="打开原文链接"
                              aria-label="打开原文链接"
                              className="m3-icon-btn m3-icon-btn-sm"
                              onClick={e => {
                                if (e.defaultPrevented) return
                                window.open(safeUrl, '_blank', 'noopener,noreferrer')
                              }}
                            >
                              <Icon name="externalLink" size={15} />
                            </M3eIconButton>
                          )}
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="删除此记录"
                            aria-label="删除此记录"
                            data-tone="danger"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              void handleDeleteOne(item)
                            }}
                          >
                            <Icon name="trash" size={15} />
                          </M3eIconButton>
                        </div>
                      </div>
                    </div>
                  </M3eCard>
                )
              })}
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
  )
}
