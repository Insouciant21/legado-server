import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api, SourceSummary, UNGROUPED_SOURCE_GROUP } from './api'
import { Icon } from './icons'

export interface SearchScopePickerModalProps {
  selectedGroups: string[]
  selectedSourceIds: string[]
  onApply: (groups: string[], sourceIds: string[]) => void
  onClose: () => void
}

export function selectedGroupForSource(item: Pick<SourceSummary, 'group'>, selectedGroups: string[]) {
  const group = item.group?.trim() || UNGROUPED_SOURCE_GROUP
  return selectedGroups.find(selected => selected.toLowerCase() === group.toLowerCase())
}

export function expandGroupWithoutSource(
  selectedGroups: string[],
  selectedSourceIds: string[],
  group: string,
  excludedSourceId: string,
  groupMemberIds: string[],
) {
  return {
    groups: selectedGroups.filter(item => item !== group),
    sourceIds: [...new Set([
      ...selectedSourceIds.filter(id => id !== excludedSourceId),
      ...groupMemberIds.filter(id => id !== excludedSourceId),
    ])],
  }
}

export function SearchScopePickerModal({
  selectedGroups,
  selectedSourceIds,
  onApply,
  onClose,
}: SearchScopePickerModalProps) {
  const { t } = useTranslation()
  const [draftGroups, setDraftGroups] = useState<string[]>(selectedGroups)
  const [draftSourceIds, setDraftSourceIds] = useState<string[]>(selectedSourceIds)
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<SourceSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [pendingSourceId, setPendingSourceId] = useState<string | null>(null)

  useEffect(() => {
    const trimmed = query.trim()
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void api.sourcePicker(trimmed, [], controller.signal)
      .then(result => setItems(result.items))
      .catch(err => {
        if (controller.signal.aborted) return
        setItems([])
        setError(err instanceof Error ? err.message : t('search.scopePickerLoadFailed', '书源查询失败'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [query, retry, t])

  const selectedSet = useMemo(() => new Set(draftSourceIds), [draftSourceIds])

  const toggleSource = async (item: SourceSummary) => {
    const selectedGroup = selectedGroupForSource(item, draftGroups)
    if (!selectedGroup) {
      setDraftSourceIds(previous => previous.includes(item.id)
        ? previous.filter(id => id !== item.id)
        : [...previous, item.id])
      return
    }

    setPendingSourceId(item.id)
    setError('')
    try {
      const result = await api.sourcePicker('', [selectedGroup])
      const next = expandGroupWithoutSource(
        draftGroups,
        draftSourceIds,
        selectedGroup,
        item.id,
        result.items.map(source => source.id),
      )
      setDraftGroups(next.groups)
      setDraftSourceIds(next.sourceIds)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('search.scopePickerLoadFailed', '书源查询失败'))
    } finally {
      setPendingSourceId(null)
    }
  }

  const clear = () => {
    setDraftGroups([])
    setDraftSourceIds([])
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {t('search.scopePickerTitle', '选择搜索范围')}
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          <M3eTextField
            type="text"
            value={query}
            placeholder={t('search.scopePickerSearchPlaceholder', '筛选书源')}
            clearable
            aria-label={t('search.scopePickerSearchPlaceholder', '筛选书源')}
            onInput={event => setQuery?.((event.currentTarget as M3eTextFieldElement).value)}
            ref={(el: any) => {
              if (el && Boolean(true)) {
                window.setTimeout(() => {
                  el.focus?.()
                }, 60)
              }
            }}
            className="m3-text-field"
            style={{ width: '100%' } as CSSProperties}
          >
            <span slot="prefix" className="m3-field-prefix-icon">
              {<Icon name="search" size={16} />}
            </span>
          </M3eTextField>

          <div style={{ maxHeight: 360, overflowY: 'auto' }} aria-live="polite">
            {loading && (
              <div className="m3-row" style={{ justifyContent: 'center', padding: '32px 0' }}>
                <M3eLoadingIndicator
                  variant="uncontained"
                  aria-label="Loading"
                  className="m3-loading-indicator"
                  style={
                    {
                      '--m3e-loading-indicator-active-indicator-size': '24px',
                      '--m3e-loading-indicator-container-size': '24px',
                      width: '24px',
                      height: '24px',
                      flexShrink: 0,
                    } as CSSProperties
                  }
                />
              </div>
            )}
            {!loading && error && (
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="alert" size={16} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{error}</div>
                  </div>
                  <div className="m3-alert-action">
                    {
                      <M3eButton
                        variant="tonal"
                        size="extra-small"
                        type="button"
                        data-tone="danger"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setRetry(value => value + 1)
                        }}
                      >
                        {t('common.retry', '重试')}
                      </M3eButton>
                    }
                  </div>
                </div>
              </div>
            )}
            {!loading && !error && items.length === 0 && (
              <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '32px 0' }}>
                {t('search.scopePickerNoSources', '没有匹配的书源')}
              </div>
            )}
            {!loading && !error && items.length > 0 && (
              <div role="list" className="m3-list">
                {items.map(item => {
                  const checked =
                    selectedSet.has(item.id) || selectedGroupForSource(item, draftGroups) !== undefined
                  return (
                    <div
                      key={item.id}
                      role="listitem"
                      className={[
                        'm3-list-item',
                        checked && 'm3-list-item-active',
                        'm3-list-item-rounded',
                        'm3-list-item-clickable',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span className="m3-list-item-icon">
                        {
                          <span onClick={e => e.stopPropagation()}>
                            <M3eCheckbox
                              checked={checked}
                              onBeforeInput={e => e.preventDefault()}
                              disabled={pendingSourceId !== null}
                              aria-label={`选择搜索书源 ${item.name}`}
                              onClick={e => {
                                if (e.defaultPrevented || pendingSourceId !== null) return
                                void toggleSource(item)
                              }}
                            />
                          </span>
                        }
                      </span>
                      <button
                        type="button"
                        className="m3-list-item-trigger"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          if (pendingSourceId === null) void toggleSource(item)
                        }}
                      >
                        <span className="m3-list-item-content">
                          <span className="m3-list-item-headline">
                            <span className="m3-truncate m3-block">{item.name}</span>
                          </span>
                          <span className="m3-list-item-desc">{item.url}</span>
                        </span>
                      </button>
                      <span className="m3-list-item-end">
                        {
                          <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                            <span className="m3-tag-label">
                              {item.group || t('search.scopeUngrouped', '未分组')}
                            </span>
                          </span>
                        }
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <span className="m3-body-xs m3-muted" style={{ marginRight: 'auto' }}>
              {draftGroups.length} 分组 · {draftSourceIds.length} 书源
            </span>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              disabled={pendingSourceId !== null}
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || pendingSourceId !== null) return
                clear?.()
              }}
            >
              {t('common.clear', '清空')}
            </M3eButton>
            <M3eButton
              variant="outlined"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              {t('common.cancel', '取消')}
            </M3eButton>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              disabled={pendingSourceId !== null}
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || pendingSourceId !== null) return
                onApply(draftGroups, draftSourceIds)
                onClose()
              }}
            >
              {t('common.apply', '应用')}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
