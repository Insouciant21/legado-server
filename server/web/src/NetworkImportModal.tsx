import React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { M3eDropdown, type M3eDropdownElement } from './Dropdown'
import { api, type ImportResponse, type NetworkImportPreview } from './api'
import { Icon } from './icons'

const NO_GROUP = ''
const NEW_GROUP = '\u0000new'

interface NetworkImportModalProps {
  mode?: 'book' | 'rss'
  initialUrl?: string
  initialPreview?: NetworkImportPreview | null
  localLabel?: string
  groups?: string[]
  onClose: () => void
  onImported?: (result: ImportResponse) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export const NetworkImportModal: React.FC<NetworkImportModalProps> = ({
  mode = 'book',
  initialUrl,
  initialPreview = null,
  localLabel,
  groups = [],
  onClose,
  onImported,
  onToast,
}) => {
  const { t } = useTranslation()
  const isRss = mode === 'rss'
  const itemLabel = isRss ? '订阅源' : '书源'
  const localMode = initialPreview !== null
  const [url, setUrl] = useState(initialUrl ?? '')
  const [fetching, setFetching] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [preview, setPreview] = useState<NetworkImportPreview | null>(initialPreview)
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set((initialPreview?.sources ?? []).filter(item => item.status !== 'invalid').map(item => item.index)),
  )
  const [detailIndex, setDetailIndex] = useState<number | null>(null)
  const [groupOpen, setGroupOpen] = useState(false)
  const [groupChoice, setGroupChoice] = useState<string>(NO_GROUP)
  const [newGroupName, setNewGroupName] = useState('')
  const autoFetchedRef = useRef(false)

  const effectiveGroup = groupChoice === NEW_GROUP ? newGroupName.trim() : groupChoice

  const runPreview = useCallback(async (target: string) => {
    const value = target.trim()
    if (!value) {
      onToast(isRss ? '请填写订阅源地址' : t('source.networkImportUrlRequired', '请填写书源地址'), 'info')
      return
    }
    setFetching(true)
    try {
      const result = isRss
        ? await api.previewRssUrlImport(value)
        : await api.previewNetworkImport(value)
      setPreview(result)
      setSelected(new Set(result.sources.filter(item => item.status !== 'invalid').map(item => item.index)))
      setDetailIndex(null)
    } catch (error) {
      setPreview(null)
      setSelected(new Set())
      onToast(error instanceof Error ? error.message : t('source.networkImportFailed', '拉取失败'), 'error')
    } finally {
      setFetching(false)
    }
  }, [isRss, onToast, t])

  useEffect(() => {
    if (localMode || autoFetchedRef.current || !initialUrl?.trim()) return
    autoFetchedRef.current = true
    void runPreview(initialUrl)
  }, [initialUrl, localMode, runPreview])

  const selectable = useMemo(
    () => (preview?.sources ?? []).filter(item => item.status !== 'invalid'),
    [preview],
  )

  const toggleOne = (index: number) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const selectAll = () => setSelected(new Set(selectable.map(item => item.index)))
  const clearAll = () => setSelected(new Set())
  const invert = () => setSelected(prev => new Set(selectable.map(i => i.index).filter(index => !prev.has(index))))

  const handleConfirm = async () => {
    if (!preview) return
    const indexes = [...selected].sort((a, b) => a - b)
    if (indexes.length === 0) {
      onToast(isRss ? '请先勾选要导入的订阅源' : t('source.networkImportEmptySelection', '请先勾选要导入的书源'), 'info')
      return
    }
    setCommitting(true)
    try {
      const result = isRss
        ? await api.commitRssImport(preview.token, indexes, effectiveGroup || null)
        : await api.commitNetworkImport(preview.token, indexes, effectiveGroup || null)
      onToast(`导入完成：新增 ${result.imported} 个，更新 ${result.updated} 个`, 'success')
      onImported?.(result)
      onClose()
    } catch (error) {
      onToast(error instanceof Error ? error.message : t('source.networkImportCommitFailed', '导入失败'), 'error')
    } finally {
      setCommitting(false)
    }
  }

  const groupLabel = effectiveGroup || t('source.networkImportKeepGroup', '沿用原分组')

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between m3-wrap m3-gap-2">
            <div className="m3-row">
              <Icon name="cloudDownload" size={18} />
              <span>{isRss ? `导入${itemLabel}` : t('source.networkImportTitle', '导入书源')}</span>
            </div>
            <div className="m3-row m3-gap-1-5">
              <M3eButton
                variant={effectiveGroup ? 'tonal' : 'outlined'}
                size="extra-small"
                type="button"
                data-tone={effectiveGroup ? 'primary' : 'neutral'}
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setGroupOpen(o => !o)
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="folder" size={14} />}
                </span>
                {effectiveGroup ? `分组：${groupLabel}` : '目标分组'}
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
                    <M3eIconButton
                      variant="standard"
                      size="extra-small"
                      aria-label={t('common.more', '更多')}
                      className="m3-icon-btn m3-icon-btn-sm"
                    >
                      <Icon name="more" size={16} />
                    </M3eIconButton>
                  }
                </span>
                <M3eMenu positionX="before" positionY="below">
                  {(
                    [
                      {
                        key: 'all',
                        label: '全选',
                        icon: <Icon name="check" size={14} />,
                        onClick: selectAll,
                      },
                      {
                        key: 'none',
                        label: '取消全选',
                        icon: <Icon name="close" size={14} />,
                        onClick: clearAll,
                      },
                      {
                        key: 'invert',
                        label: '反选',
                        icon: <Icon name="refresh" size={14} />,
                        onClick: invert,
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
              <M3eIconButton
                variant="standard"
                size="extra-small"
                aria-label={t('common.close', '关闭')}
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
          {groupOpen && (
            <div className="m3-surface-box m3-grid-2">
              <M3eDropdown
                label="目标分组"
                value={groupChoice}
                aria-label="目标分组"
                className="m3-select-inner"
                style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
                onChange={e => {
                  const value = (e.currentTarget as M3eDropdownElement).value
                  const nextValue = typeof value === 'string' ? value : ''
                  if (nextValue !== groupChoice) {
                    setGroupChoice(nextValue ?? NO_GROUP)
                  }
                }}
              >
                {(
                  [
                    { value: NO_GROUP, label: '沿用原分组' },
                    ...groups.filter(Boolean).map(name => ({ value: name, label: name })),
                    { value: NEW_GROUP, label: '新建分组…' },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
              {groupChoice === NEW_GROUP && (
                <M3eTextField
                  type="text"
                  value={newGroupName}
                  label="新分组名称"
                  placeholder="输入新分组名"
                  onInput={event => setNewGroupName?.((event.currentTarget as M3eTextFieldElement).value)}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
              )}
            </div>
          )}

          {localMode ? (
            <M3eTextField
              type="text"
              value={localLabel ?? t('source.localImportLabel', '本地文件')}
              disabled
              readonly
              className="m3-text-field"
              style={{ width: '100%' } as CSSProperties}
            >
              <span slot="prefix" className="m3-field-prefix-icon">
                {<Icon name="file" size={16} />}
              </span>
            </M3eTextField>
          ) : (
            <div className="m3-row">
              <M3eTextField
                type="text"
                value={url}
                placeholder="https://example.com/book-sources.json"
                hideSubscript="always"
                onInput={event => {
                  const val = (event.currentTarget as M3eTextFieldElement).value
                  setUrl(val)
                  setPreview(null)
                  setSelected(new Set())
                }}
                onKeyDown={e => {
                  if (e.defaultPrevented) return
                  if (e.key === 'Enter') void runPreview(url)
                }}
                className="m3-text-field"
                style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1 })}
              >
                <span slot="prefix" className="m3-field-prefix-icon">
                  {<Icon name="globe" size={16} />}
                </span>
              </M3eTextField>
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={fetching}
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented || fetching) return
                  void runPreview(url)
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="cloudDownload" size={15} />}
                </span>
                {fetching ? '拉取中…' : '拉取'}
              </M3eButton>
            </div>
          )}

          {preview && (
            <div className="m3-stack m3-gap-2-5">
              <div className="m3-card m3-alert-card m3-alert-info">
                <div role="status" className="m3-alert">
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">
                      共 {preview.total} 条：新增 {preview.newCount}，更新 {preview.updateCount}，不可导入{' '}
                      {preview.invalidCount}
                    </div>
                  </div>
                </div>
              </div>

              <div className="m3-stack" style={{ gap: 6, maxHeight: 340, overflowY: 'auto' }}>
                {preview.sources.map(item => {
                  const invalid = item.status === 'invalid'
                  const checked = selected.has(item.index)
                  const expanded = detailIndex === item.index && !invalid
                  return (
                    <M3eCard
                      key={item.index}
                      variant="outlined"
                      className="m3-card m3-card-outlined"
                      style={
                        { '--legado-card-padding': '8px 12px', opacity: invalid ? 0.65 : 1 } as CSSProperties
                      }
                    >
                      <div className="m3-card-body">
                        <div className="m3-between">
                          <label className="m3-control-label">
                            <M3eCheckbox
                              checked={checked}
                              onBeforeInput={e => e.preventDefault()}
                              disabled={invalid}
                              onClick={e => {
                                if (e.defaultPrevented || invalid) return
                                toggleOne(item.index)
                              }}
                            />
                            <span>
                              {<span className="m3-body-sm m3-truncate m3-medium">{item.name}</span>}
                            </span>
                          </label>
                          <div className="m3-row m3-gap-1-5">
                            <span
                              className={[
                                'm3-tag',
                                'm3-tag-' + 'tonal',
                                'm3-tag-' +
                                  (invalid ? 'error' : item.status === 'update' ? 'primary' : 'success'),
                                'm3-tag-xs',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                            >
                              <span className="m3-tag-label">
                                {invalid ? '不可导入' : item.status === 'update' ? '更新' : '新增'}
                              </span>
                            </span>
                            {invalid ? (
                              <span
                                className="m3-body-xs m3-truncate"
                                style={{ maxWidth: 140, color: 'var(--md-sys-color-error)' }}
                                title={item.reason ?? undefined}
                              >
                                {item.reason}
                              </span>
                            ) : (
                              <M3eIconButton
                                variant="standard"
                                size="extra-small"
                                title="查看详情"
                                aria-label="查看详情"
                                className="m3-icon-btn m3-icon-btn-sm"
                                onClick={e => {
                                  if (e.defaultPrevented) return
                                  setDetailIndex(detailIndex === item.index ? null : item.index)
                                }}
                              >
                                <Icon name="chevronDown" size={15} />
                              </M3eIconButton>
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div
                            className="m3-body-xs m3-muted m3-mono"
                            style={{ paddingTop: 6, wordBreak: 'break-all' }}
                          >
                            地址：{item.url || '—'}
                          </div>
                        )}
                      </div>
                    </M3eCard>
                  )
                })}
              </div>

              <div>
                <M3eButton
                  variant="tonal"
                  size="extra-small"
                  type="button"
                  disabled={selectable.length === 0}
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented || selectable.length === 0 || false) return
                    if (selectable.length > 0 && selected.size === selectable.length) {
                      clearAll()
                    } else {
                      selectAll()
                    }
                  }}
                >
                  {selectable.length > 0 && selected.size === selectable.length
                    ? `取消全选（${selected.size}/${selectable.length}）`
                    : `全选（${selected.size}/${selectable.length}）`}
                </M3eButton>
              </div>
            </div>
          )}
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
                onClose?.()
              }}
            >
              {t('common.cancel', '取消')}
            </M3eButton>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={committing}
              disabled={!preview || committing || fetching}
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || !preview || committing || fetching || committing) return
                void handleConfirm()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {committing ? '导入中…' : '确认导入'}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
