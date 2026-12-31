import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api, SourceHealthCheckItem, SourceSummary } from './api'
import { confirmDialog } from './ConfirmDialog'
import { Icon } from './icons'

interface SourceHealthModalProps {
  sources: SourceSummary[]
  onClose: () => void
  onSourcesChange: () => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

type TabFilter = 'all' | 'valid' | 'slow' | 'failed'

export function SourceHealthModal({
  sources,
  onClose,
  onSourcesChange,
  onToast,
}: SourceHealthModalProps) {
  const { t } = useTranslation()
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ total: number; checked: number }>({ total: sources.length, checked: 0 })
  const [results, setResults] = useState<SourceHealthCheckItem[]>([])
  const [activeTab, setActiveTab] = useState<TabFilter>('all')
  const [filterQuery, setFilterQuery] = useState('')
  const [durationMs, setDurationMs] = useState(0)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const startTimeRef = useRef<number>(0)

  const stats = useMemo(() => {
    let valid = 0
    let slow = 0
    let failed = 0
    for (const r of results) {
      if (r.statusCategory === 'valid') valid++
      else if (r.statusCategory === 'slow') slow++
      else failed++
    }
    return { total: results.length, valid, slow, failed }
  }, [results])

  const filteredResults = useMemo(() => {
    return results.filter(item => {
      if (activeTab === 'valid' && item.statusCategory !== 'valid') return false
      if (activeTab === 'slow' && item.statusCategory !== 'slow') return false
      if (activeTab === 'failed' && item.statusCategory !== 'failed' && item.statusCategory !== 'blocked') return false
      if (filterQuery) {
        const q = filterQuery.toLowerCase()
        return item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)
      }
      return true
    })
  }, [results, activeTab, filterQuery])

  const startCheck = async (targetIds?: string[]) => {
    const idsToCheck = targetIds ?? sources.map(s => s.id)
    if (idsToCheck.length === 0) {
      onToast(t('source.noSourcesToCheck', '没有可检测的书源'), 'info')
      return
    }
    setRunning(true)
    setProgress({ total: idsToCheck.length, checked: 0 })
    startTimeRef.current = Date.now()
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = window.setInterval(() => setDurationMs(Date.now() - startTimeRef.current), 100)

    try {
      const resp = await api.healthCheckSources(idsToCheck, 5000)
      if (targetIds && targetIds.length < sources.length) {
        setResults(prev => {
          const map = new Map(prev.map(item => [item.id, item]))
          for (const item of resp.results) map.set(item.id, item)
          return Array.from(map.values())
        })
      } else {
        setResults(resp.results)
      }
      setDurationMs(resp.durationMs)
      setProgress({ total: idsToCheck.length, checked: idsToCheck.length })
      onToast(`体检完成：${resp.successCount} 正常，${resp.slowCount} 迟缓，${resp.failedCount} 失效`, resp.failedCount > 0 ? 'info' : 'success')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '体检请求失败', 'error')
    } finally {
      setRunning(false)
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }

  useEffect(() => {
    void startCheck()
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [])

  const handleBatchDisableFailed = async () => {
    const failedItems = results.filter(r => r.statusCategory === 'failed' || r.statusCategory === 'blocked')
    if (failedItems.length === 0) {
      onToast('当前无失效书源需要停用', 'info')
      return
    }
    setBusyAction('disable_failed')
    try {
      const resp = await api.batchSources('disable', failedItems.map(i => i.id))
      onToast(`已停用 ${resp.affected} 个失效书源`, 'success')
      onSourcesChange()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '停用失败', 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleBatchDeleteFailed = async () => {
    const failedItems = results.filter(r => r.statusCategory === 'failed' || r.statusCategory === 'blocked')
    if (failedItems.length === 0) {
      onToast('当前无失效书源需要删除', 'info')
      return
    }
    const names = failedItems.slice(0, 3).map(i => i.name).join('、') + (failedItems.length > 3 ? ` 等共 ${failedItems.length} 个` : '')
    const confirmed = await confirmDialog({
      title: '彻底删除失效书源',
      message: `确定彻底删除以下 ${failedItems.length} 个失效书源吗？\n（${names}）\n删除后不可恢复！`,
      confirmLabel: '彻底删除',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusyAction('delete_failed')
    try {
      const resp = await api.batchSources('delete', failedItems.map(i => i.id))
      onToast(`已删除 ${resp.affected} 个失效书源`, 'success')
      setResults(prev => prev.filter(r => r.statusCategory !== 'failed' && r.statusCategory !== 'blocked'))
      onSourcesChange()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败', 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleRetryFailed = () => {
    const failedIds = results.filter(r => r.statusCategory === 'failed' || r.statusCategory === 'blocked').map(r => r.id)
    if (failedIds.length === 0) {
      onToast('没有失效书源需要重试', 'info')
      return
    }
    void startCheck(failedIds)
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-xl  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between">
            <div className="m3-row">
              <Icon name="activity" size={18} className={running ? 'spin' : undefined} />
              <span>{t('source.healthCheckTitle', '书源体检')}</span>
              <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                <span className="m3-tag-label">
                  {running
                    ? `${(durationMs / 1000).toFixed(1)}s`
                    : `${stats.total} 源 · ${(durationMs / 1000).toFixed(1)}s`}
                </span>
              </span>
            </div>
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
        }
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          <M3eLinearProgressIndicator
            variant="wavy"
            mode={running ? 'indeterminate' : 'determinate'}
            value={progress.total > 0 ? Math.round((progress.checked / progress.total) * 100) : 100}
            max={100}
            style={{ width: '100%' }}
          />

          <div className="m3-between m3-wrap m3-gap-2-5">
            <div style={{ flex: '1 1 300px', minWidth: 0 }}>
              <div className="m3-tabs-wrap">
                <M3eTabs className="m3-tabs" variant="secondary" stretch={false}>
                  {(
                    [
                      { value: 'all', label: `全部 (${stats.total})` },
                      { value: 'valid', label: `正常 (${stats.valid})` },
                      { value: 'slow', label: `迟缓 (${stats.slow})` },
                      { value: 'failed', label: `失效 (${stats.failed})` },
                    ] as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
                  ).map(tabItem => (
                    <M3eTab
                      key={tabItem.value}
                      selected={tabItem.value === activeTab}
                      onClick={() => {
                        if (tabItem.value !== activeTab) {
                          setActiveTab((tabItem.value as TabFilter) || 'all')
                        }
                      }}
                    >
                      {tabItem.icon ? (
                        <span slot="icon" className="m3-tab-icon">
                          {tabItem.icon}
                        </span>
                      ) : null}
                      {tabItem.label}
                      {typeof tabItem.badge === 'number' && tabItem.badge > 0 ? (
                        <span className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</span>
                      ) : null}
                    </M3eTab>
                  ))}
                </M3eTabs>
              </div>
            </div>
            <M3eTextField
              type="text"
              value={filterQuery}
              placeholder="筛选结果"
              clearable
              onInput={event => setFilterQuery?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={Object.assign({ width: '100%' } as CSSProperties, { width: 220 })}
            >
              <span slot="prefix" className="m3-field-prefix-icon">
                {<Icon name="search" size={15} />}
              </span>
            </M3eTextField>
          </div>

          <div className="m3-between m3-wrap m3-gap-2">
            <div className="m3-row-wrap">
              <M3eButton
                variant="outlined"
                size="extra-small"
                type="button"
                disabled={running || busyAction !== null}
                data-tone="neutral"
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || running || busyAction !== null) return
                  void startCheck()
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="refresh" size={14} className={running ? 'spin' : ''} />}
                </span>
                {running ? '体检中…' : '重新全量体检'}
              </M3eButton>
              {stats.failed > 0 && !running && (
                <M3eButton
                  variant="tonal"
                  size="extra-small"
                  type="button"
                  disabled={busyAction !== null}
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented || busyAction !== null) return
                    handleRetryFailed?.()
                  }}
                >
                  重试失效项 ({stats.failed})
                </M3eButton>
              )}
            </div>
            {stats.failed > 0 && (
              <div className="m3-row-wrap">
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  type="button"
                  loading={busyAction === 'disable_failed'}
                  disabled={running || busyAction !== null}
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (
                      e.defaultPrevented ||
                      running ||
                      busyAction !== null ||
                      busyAction === 'disable_failed'
                    )
                      return
                    void handleBatchDisableFailed()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  停用失效源 ({stats.failed})
                </M3eButton>
                <M3eButton
                  variant="tonal"
                  size="extra-small"
                  type="button"
                  loading={busyAction === 'delete_failed'}
                  disabled={running || busyAction !== null}
                  data-tone="danger"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (
                      e.defaultPrevented ||
                      running ||
                      busyAction !== null ||
                      busyAction === 'delete_failed'
                    )
                      return
                    void handleBatchDeleteFailed()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  删除失效源 ({stats.failed})
                </M3eButton>
              </div>
            )}
          </div>

          <div className="m3-stack" style={{ gap: 8, maxHeight: '48vh', overflowY: 'auto' }}>
            {filteredResults.length === 0 ? (
              <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '28px 0' }}>
                {running ? '检测中…' : '无匹配结果'}
              </div>
            ) : (
              filteredResults.map(item => {
                let tone: M3TagTone = 'success'
                let badgeText = '连通正常'
                if (item.statusCategory === 'slow') {
                  tone = 'warning'
                  badgeText = '响应较慢'
                } else if (item.statusCategory === 'blocked') {
                  tone = 'warning'
                  badgeText = '访问受限'
                } else if (item.statusCategory === 'failed') {
                  tone = 'error'
                  badgeText = '连接失效'
                }

                return (
                  <M3eCard
                    key={item.id}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                    style={{ '--legado-card-padding': '10px 12px' } as CSSProperties}
                  >
                    <div className="m3-card-body">
                      <div className="m3-between">
                        <div className="m3-stack m3-flex-1 m3-gap-1">
                          <div className="m3-row-wrap m3-gap-1-5">
                            <span className="m3-title-sm m3-truncate">{item.name}</span>
                            <span
                              className={['m3-tag', 'm3-tag-' + 'tonal', 'm3-tag-' + tone, 'm3-tag-xs']
                                .filter(Boolean)
                                .join(' ')}
                            >
                              <span className="m3-tag-label">{badgeText}</span>
                            </span>
                            {item.latencyMs > 0 && (
                              <span className="m3-tag m3-tag-outlined m3-tag-neutral m3-tag-xs">
                                <span className="m3-tag-label">{item.latencyMs}ms</span>
                              </span>
                            )}
                            {item.statusCode > 0 && (
                              <span className="m3-tag m3-tag-outlined m3-tag-neutral m3-tag-xs">
                                <span className="m3-tag-label">HTTP {item.statusCode}</span>
                              </span>
                            )}
                          </div>
                          <span className="m3-body-xs m3-muted m3-mono m3-truncate" title={item.id}>
                            {item.id}
                          </span>
                          {item.error && (
                            <span className="m3-body-xs" style={{ color: 'var(--md-sys-color-error)' }}>
                              {item.error}
                            </span>
                          )}
                        </div>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          disabled={running}
                          title="单独重测"
                          aria-label="单独重测"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented || running) return
                            void startCheck([item.id])
                          }}
                        >
                          <Icon name="refresh" size={15} />
                        </M3eIconButton>
                      </div>
                    </div>
                  </M3eCard>
                )
              })
            )}
          </div>
        </div>
      </div>
    </M3eDialog>
  )
}

type M3TagTone = 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error' | 'neutral' | 'comic' | 'audio'
