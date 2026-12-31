import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { confirmDialog } from './ConfirmDialog'
import {
  api,
  getCsrfToken,
  onCsrfTokenChange,
  type KindleCacheTaskItem,
  type KindleAutoPublishBlocker,
  type KindleAutoPublishStatus,
  type KindleDevice,
  type KindlePairingCode,
  type KindleProgressConflict,
  type KindleProgressPosition,
  type KindlePublication,
  type KindleRealtimeTopic,
} from './api'
import type { DeviceTaskTab } from './appRoutes'
import { CacheTasksPanel, isCacheTaskItem } from './features/devices/CacheTasksPanel'
import { Icon } from './icons'
import { isLocalBook } from './localBook'
import { getShelfSnapshot } from './offlineCache'
import { useKindleRealtime } from './kindleRealtimeStore'

type Props = {
  tab?: DeviceTaskTab
  onTabChange?: (tab: DeviceTaskTab) => void
  onOpenShelf?: () => void
  onShelfTaskCountChange?: (count: number) => void
}

type KindleTab = DeviceTaskTab

function formatSeen(value?: string | null): string {
  if (!value) return '尚未连接'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN')
}

function progressPositionLabel(position?: KindleProgressPosition | null): string {
  if (!position) return '暂无已保存位置'
  const percent = Math.max(0, Math.min(100, position.chapter_progress * 100))
  return `第 ${position.chapter_index + 1} 章 · ${percent.toFixed(percent >= 10 ? 0 : 1)}%`
}

function progressPositionMeta(position?: KindleProgressPosition | null): string {
  if (!position) return '服务器还没有记录'
  const device = position.device_name || 'WebUI'
  return `${device} · ${formatSeen(position.recorded_at)}`
}

function draftOperationLabel(operation: string): string {
  if (operation === 'add_book') return '新增'
  if (operation === 'delete_book') return '移出'
  if (operation === 'change_source') return '换源'
  if (operation === 'update_book') return '更新'
  return operation
}

function draftOperationTone(operation: string): M3TagTone {
  if (operation === 'add_book') return 'success'
  if (operation === 'delete_book') return 'error'
  if (operation === 'change_source') return 'tertiary'
  if (operation === 'update_book') return 'primary'
  return 'neutral'
}

function autoBlockerStateLabel(state: string): string {
  if (state === 'not_started') return '等待开始缓存'
  if (state === 'idle') return '等待缓存'
  if (state === 'pending') return '缓存排队中'
  if (state === 'caching') return '正在缓存'
  if (state === 'partial') return '仅完成部分缓存'
  if (state === 'failed') return '缓存失败'
  if (state === 'paused') return '缓存已暂停'
  return state
}

function autoPublishStateLabel(status: KindleAutoPublishStatus): string {
  if (!status.enabled || status.state === 'disabled') return '自动上架已关闭'
  if (status.state === 'observing') return status.changes > 0 ? '正在检查上架条件' : '正在监听书架改动'
  if (status.state === 'caching') return '等待书籍完成缓存'
  if (status.state === 'blocked') return '缓存失败，自动上架已暂停'
  if (status.state === 'waiting') {
    return status.current_book_title ? `《${status.current_book_title}》缓存完成，等待上架` : '缓存已完成，等待上架'
  }
  if (status.state === 'publishing') {
    return status.current_book_title ? `正在将《${status.current_book_title}》上架到 Kindle` : '正在上架到 Kindle 书架'
  }
  if (status.state === 'failed') return '自动上架暂时失败'
  return status.state
}

function autoPublishStateHint(status: KindleAutoPublishStatus): string {
  if (!status.enabled || status.state === 'disabled') return 'LEGADO_KINDLE_AUTO_PUBLISH=true'
  if (status.state === 'caching') return `${status.blockers.length} 本缓存中`
  if (status.state === 'failed' && status.next_retry_at) return `重试时间：${formatSeen(status.next_retry_at)}`
  return ''
}

function autoBlockerProgress(blocker: KindleAutoPublishBlocker): number {
  if (blocker.total_chapters <= 0) return 0
  return Math.max(0, Math.min(100, Math.round(blocker.cached_chapters / blocker.total_chapters * 100)))
}

function publishRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `publish_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

export function KindleDevicesModal({
  tab,
  onTabChange,
  onOpenShelf,
  onShelfTaskCountChange,
}: Props) {
  const {
    devices,
    conflicts,
    draft,
    autoStatus,
    cache: cacheSnapshot,
    loaded,
    topicErrors,
    connected,
    authError,
    error: realtimeError,
    refresh,
  } = useKindleRealtime()
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [autoRetrying, setAutoRetrying] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [lastPublication, setLastPublication] = useState<KindlePublication | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [pairing, setPairing] = useState<KindlePairingCode | null>(null)
  const [copiedCode, setCopiedCode] = useState(false)
  const [internalTab, setInternalTab] = useState<KindleTab>('devices')
  const activeTab = tab ?? internalTab
  const setActiveTab = (next: KindleTab) => {
    setInternalTab(next)
    onTabChange?.(next)
  }
  const sessionGenRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)

  const clearPairingState = () => {
    sessionGenRef.current += 1
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    setPairing(null)
    setCopiedCode(false)
    setBusy(prev => (prev === 'pair' ? '' : prev))
  }

  useEffect(() => {
    if (authError) clearPairingState()
  }, [authError])

  useEffect(() => {
    const off = onCsrfTokenChange(() => {
      clearPairingState()
    })
    return () => {
      off()
      sessionGenRef.current += 1
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const hasCsrf = Boolean(getCsrfToken())
  const offlineCacheTasks = useMemo<KindleCacheTaskItem[] | null>(() => {
    if (loaded.cache || cacheSnapshot) return null
    const shouldFallback = !hasCsrf || Boolean(topicErrors.cache) || Boolean(realtimeError) || authError
    if (!shouldFallback) return null
    const snapshot = getShelfSnapshot()
    if (!snapshot || snapshot.length === 0) return null
    return (snapshot as KindleCacheTaskItem[])
      .filter(item => !isLocalBook(item) && isCacheTaskItem(item))
      .map(item => ({
        sourceId: item.sourceId,
        bookUrl: item.bookUrl,
        name: item.name,
        author: item.author,
        bookKind: item.bookKind,
        cacheState: item.cacheState,
        cachedChapters: item.cachedChapters,
        totalChapters: item.totalChapters,
        catalogChapters: item.catalogChapters,
        cacheError: item.cacheError,
      }))
  }, [loaded.cache, cacheSnapshot, hasCsrf, topicErrors.cache, realtimeError, authError])
  const isCacheOfflineSnapshot = offlineCacheTasks !== null
  const cacheTasks = cacheSnapshot?.tasks ?? offlineCacheTasks ?? []

  useEffect(() => {
    if (!isCacheOfflineSnapshot && cacheSnapshot && onShelfTaskCountChange) {
      onShelfTaskCountChange(cacheSnapshot.shelfTaskCount)
    }
  }, [cacheSnapshot, isCacheOfflineSnapshot, onShelfTaskCountChange])

  const activeTopicError = activeTab === 'cache'
    ? topicErrors.cache
    : activeTab === 'devices'
      ? topicErrors.devices
      : activeTab === 'sync'
        ? topicErrors.conflicts
        : topicErrors.draft || topicErrors.auto
  const displayError = activeTab === 'cache'
    ? (error || activeTopicError || realtimeError || (!hasCsrf && !authError ? '离线模式或未建立会话，暂无法读取设备状态' : ''))
    : (error || activeTopicError || realtimeError || (!hasCsrf && !authError ? '离线模式或未建立会话，暂无法读取设备状态' : ''))
  const hasLoadFailure = authError || !hasCsrf || Boolean(realtimeError)

  const devicesLoading = !loaded.devices && !hasLoadFailure && !topicErrors.devices
  const conflictsLoading = !loaded.conflicts && !hasLoadFailure && !topicErrors.conflicts
  const draftLoading = !loaded.draft && !hasLoadFailure && !topicErrors.draft
  const autoStatusLoading = !loaded.auto && !hasLoadFailure && !topicErrors.auto

  const activeDevices = devices.filter(item => !item.revoked_at)
  const activeLoading = manualRefreshing || (
    activeTab === 'cache'
      ? (!loaded.cache && !isCacheOfflineSnapshot && !hasLoadFailure && !topicErrors.cache)
      : activeTab === 'devices'
        ? devicesLoading
        : activeTab === 'sync'
          ? conflictsLoading
          : draftLoading || autoStatusLoading
  )

  const createCode = async () => {
    const gen = sessionGenRef.current
    setBusy('pair')
    setError('')
    try {
      const result = await api.createKindlePairingCode('Kindle')
      if (gen !== sessionGenRef.current) return
      setPairing(result)
    } catch (err) {
      if (gen !== sessionGenRef.current) return
      setError(err instanceof Error ? err.message : '生成配对码失败')
    } finally {
      if (gen === sessionGenRef.current) setBusy('')
    }
  }

  const revoke = async (device: KindleDevice) => {
    const confirmed = await confirmDialog({
      title: '撤销设备',
      message: `撤销设备“${device.device_name}”吗？撤销后，该设备将无法同步书架和阅读进度。`,
      confirmLabel: '撤销',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusy(device.device_id)
    setError('')
    try {
      await api.revokeKindleDevice(device.device_id)
      if (!connected) await refresh(['devices'])
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销设备失败')
    } finally {
      setBusy('')
    }
  }

  const deleteRevoked = async (device: KindleDevice) => {
    const confirmed = await confirmDialog({
      title: '永久删除设备',
      message: `永久删除已撤销设备“${device.device_name}”吗？该操作不可恢复。`,
      confirmLabel: '永久删除',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusy(device.device_id)
    setError('')
    try {
      await api.deleteKindleDevice(device.device_id)
      if (!connected) await refresh(['devices'])
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除设备失败')
    } finally {
      setBusy('')
    }
  }

  const refreshActiveTab = async () => {
    if (authError || !hasCsrf) {
      window.location.reload()
      return
    }
    setError('')
    setManualRefreshing(true)
    const topics: KindleRealtimeTopic[] = activeTab === 'devices'
      ? ['devices']
      : activeTab === 'cache'
        ? ['cache']
        : activeTab === 'sync'
          ? ['conflicts']
          : ['draft', 'auto']
    try {
      await refresh(topics)
    } finally {
      setManualRefreshing(false)
    }
  }

  const publishDraft = async () => {
    if (!draft || draft.changes.length === 0 || publishing) return
    const confirmed = await confirmDialog({
      title: '立即上架',
      message: '立即上架当前改动？书籍需要先完成全本缓存。',
      confirmLabel: '上架',
    })
    if (!confirmed) return
    setPublishing(true)
    setError('')
    try {
      const publication = await api.publishKindleDraft(draft.draft_version, publishRequestId())
      setLastPublication(publication)
      if (!connected) await refresh(['draft', 'auto'])
    } catch (err) {
      setError(err instanceof Error ? err.message : '上架书架失败')
    } finally {
      setPublishing(false)
    }
  }

  const retryAutoPublish = async () => {
    if (autoRetrying) return
    setAutoRetrying(true)
    setError('')
    try {
      await api.retryKindleAutoPublish()
      if (!connected) await refresh(['auto', 'draft'])
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求自动上架重试失败')
    } finally {
      setAutoRetrying(false)
    }
  }

  const resolveConflict = async (conflict: KindleProgressConflict, resolution: 'server' | 'kindle') => {
    const busyKey = `${conflict.conflict_id}:${resolution}`
    setBusy(busyKey)
    setError('')
    try {
      await api.resolveKindleProgressConflict(conflict.conflict_id, resolution, conflict.current?.progress_version)
      if (!connected) await refresh(['conflicts'])
    } catch (err) {
      setError(err instanceof Error ? err.message : '解决阅读进度冲突失败')
      await refresh(['conflicts'])
    } finally {
      setBusy('')
    }
  }

  const pendingChanges = draft?.changes.length ?? 0

  const content = (
    <div className="m3-stack m3-gap-4">
      <div className="m3-between m3-wrap m3-gap-2-5">
        <h1 className="m3-title-lg m3-desktop-title">设备与任务</h1>
        <div className="m3-row" style={{ gap: 8, marginLeft: 'auto' }}>
          <span className="m3-tag m3-tag-tonal m3-tag-primary">
            <span className="m3-tag-label">在线配对 {activeDevices.length} 台</span>
          </span>
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            loading={activeLoading}
            data-tone="neutral"
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented || activeLoading) return
              refreshActiveTab?.()
            }}
          >
            <M3eLoadingIndicator slot="loading-indicator" />
            <span slot="icon" className="m3-slot-icon">
              {<Icon name="refresh" size={15} />}
            </span>
            刷新
          </M3eButton>
        </div>
      </div>

      {/* Clean MD3 Tabs — badge ONLY when actionable count > 0, never a dot on every tab */}
      <div className="m3-tabs-wrap">
        <M3eTabs className="m3-tabs" variant="primary" stretch={false}>
          {(
            [
              { value: 'devices', label: '设备', icon: <Icon name="device" size={16} /> },
              {
                value: 'cache',
                label: '缓存',
                icon: <Icon name="cloudDownload" size={16} />,
                badge: cacheTasks.length,
              },
              {
                value: 'sync',
                label: '冲突',
                icon: <Icon name="refresh" size={16} />,
                badge: conflicts.length,
              },
              {
                value: 'publish',
                label: '上架',
                icon: <Icon name="send" size={16} />,
                badge: pendingChanges,
              },
            ] as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
          ).map(tabItem => (
            <M3eTab
              key={tabItem.value}
              selected={tabItem.value === activeTab}
              onClick={() => {
                if (tabItem.value !== activeTab) {
                  const next = (tabItem.value as KindleTab) || 'devices'
                  setActiveTab(next)
                  if (next === 'cache') {
                    if (!connected) void refresh(['cache'])
                  } else if (!connected) {
                    if (next === 'sync') void refresh(['conflicts'])
                    if (next === 'publish') void refresh(['draft', 'auto'])
                  }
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

      {displayError && (
        <div className="m3-card m3-alert-card m3-alert-error">
          <div role="alert" className="m3-alert">
            <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
            <div className="m3-alert-body">
              <div className="m3-alert-content">{displayError}</div>
            </div>
          </div>
        </div>
      )}

      <div style={{ display: activeTab === 'cache' ? undefined : 'none' }}>
        <CacheTasksPanel
          tasks={cacheTasks}
          loading={activeLoading}
          isOfflineSnapshot={isCacheOfflineSnapshot}
          onOpenShelf={onOpenShelf}
          onRequestRefresh={() => {
            void refresh(['cache'])
          }}
          hasLoadError={
            !loaded.cache &&
            !isCacheOfflineSnapshot &&
            (hasLoadFailure || Boolean(topicErrors.cache) || Boolean(error))
          }
        />
      </div>

      {activeTab === 'devices' && (
        <div className="m3-stack m3-gap-3-5">
          <div className="m3-row-wrap">
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={busy === 'pair'}
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || busy === 'pair') return
                void createCode()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              <span slot="icon" className="m3-slot-icon">
                {<Icon name="plus" size={15} />}
              </span>
              {busy === 'pair' ? '生成中…' : '生成配对码'}
            </M3eButton>
          </div>

          {pairing && (
            <div
              className="m3-stack"
              style={{
                padding: 16,
                borderRadius: 16,
                backgroundColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-on-primary-container)',
                gap: 10,
              }}
            >
              <div className="m3-between">
                <div className="m3-row">
                  <Icon name="wifi" size={17} />
                  <span className="m3-title-sm" style={{ color: 'inherit' }}>
                    配对码
                  </span>
                </div>
                <M3eButton
                  variant="filled"
                  size="extra-small"
                  type="button"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    const gen = sessionGenRef.current
                    void navigator.clipboard
                      ?.writeText(pairing.pairing_code)
                      .then(() => {
                        if (gen !== sessionGenRef.current) return
                        setCopiedCode(true)
                        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
                        copyTimerRef.current = window.setTimeout(() => {
                          copyTimerRef.current = null
                          if (gen === sessionGenRef.current) setCopiedCode(false)
                        }, 1800)
                      })
                      .catch(() => undefined)
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name={copiedCode ? 'check' : 'copy'} size={14} />}
                  </span>
                  {copiedCode ? '已复制' : '复制'}
                </M3eButton>
              </div>
              <div
                className="m3-mono"
                style={{
                  fontSize: '1.75rem',
                  fontWeight: 700,
                  letterSpacing: 5,
                  padding: '8px 14px',
                  borderRadius: 12,
                  width: 'fit-content',
                  backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                {pairing.pairing_code}
              </div>
              <span className="m3-body-xs" style={{ opacity: 0.85 }}>
                有效期至 {formatSeen(pairing.expires_at)}
              </span>
            </div>
          )}

          {devicesLoading ? (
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
          ) : devices.length === 0 ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="device" size={22} />}</div>
                  <div className="m3-empty-title">{'暂无配对设备'}</div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <div className="m3-stack m3-gap-2-5">
              {devices.map(device => (
                <M3eCard
                  key={device.device_id}
                  variant="outlined"
                  className="m3-card m3-card-outlined"
                  style={
                    {
                      '--legado-card-padding': '14px',
                      opacity: device.revoked_at ? 0.72 : 1,
                    } as CSSProperties
                  }
                >
                  <div className="m3-card-body">
                    <div className="m3-between m3-wrap m3-gap-2-5">
                      <div className="m3-row" style={{ gap: 12, flex: '1 1 200px', minWidth: 0 }}>
                        <div
                          style={{
                            width: 40,
                            height: 40,
                            borderRadius: 9999,
                            display: 'grid',
                            placeItems: 'center',
                            flexShrink: 0,
                            backgroundColor: device.revoked_at
                              ? 'var(--md-sys-color-surface-container-high)'
                              : 'var(--md-sys-color-primary-container)',
                            color: device.revoked_at
                              ? 'var(--md-sys-color-on-surface-variant)'
                              : 'var(--md-sys-color-on-primary-container)',
                          }}
                        >
                          <Icon name="device" size={18} />
                        </div>
                        <div className="m3-stack" style={{ gap: 4, flex: 1, minWidth: 0 }}>
                          <div className="m3-row-wrap m3-gap-1-5">
                            <span className="m3-title-sm" style={{ wordBreak: 'break-word' }}>
                              {device.device_name}
                            </span>
                            <span
                              className={[
                                'm3-tag',
                                'm3-tag-' + 'tonal',
                                'm3-tag-' + (device.revoked_at ? 'neutral' : 'success'),
                                'm3-tag-xs',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                            >
                              <span className="m3-tag-label">{device.revoked_at ? '已撤销' : '已配对'}</span>
                            </span>
                          </div>
                          <span className="m3-body-xs m3-muted">
                            {device.revoked_at
                              ? `撤销于 ${formatSeen(device.revoked_at)}`
                              : `最后连接 ${formatSeen(device.last_seen_at)}`}
                          </span>
                        </div>
                      </div>
                      <M3eButton
                        variant="tonal"
                        size="extra-small"
                        type="button"
                        loading={busy === device.device_id}
                        data-tone="danger"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented || busy === device.device_id) return
                          void (device.revoked_at ? deleteRevoked(device) : revoke(device))
                        }}
                      >
                        <M3eLoadingIndicator slot="loading-indicator" />
                        <span slot="icon" className="m3-slot-icon">
                          {<Icon name="trash" size={14} />}
                        </span>
                        {device.revoked_at ? '删除' : '撤销'}
                      </M3eButton>
                    </div>
                  </div>
                </M3eCard>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'sync' && (
        <div className="m3-stack">
          {conflictsLoading ? (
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
          ) : conflicts.length === 0 ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="checkCircle" size={22} />}</div>
                  <div className="m3-empty-title">{'无进度冲突'}</div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <div className="m3-stack m3-gap-2-5" aria-live="polite">
              {conflicts.map(conflict => {
                const serverBusy = busy === `${conflict.conflict_id}:server`
                const kindleBusy = busy === `${conflict.conflict_id}:kindle`
                return (
                  <M3eCard
                    key={conflict.conflict_id}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                    style={{ '--legado-card-padding': '14px' } as CSSProperties}
                  >
                    <div className="m3-card-body">
                      <div className="m3-stack">
                        <div className="m3-between">
                          <div className="m3-stack m3-gap-0-5">
                            <span className="m3-title-sm m3-truncate">{conflict.title}</span>
                            <span className="m3-body-xs m3-muted">{formatSeen(conflict.created_at)}</span>
                          </div>
                          <span className="m3-tag m3-tag-tonal m3-tag-warning">
                            <span className="m3-tag-label">待处理</span>
                          </span>
                        </div>
                        <div className="m3-grid-2">
                          <div className="m3-surface-box m3-stack" style={{ gap: 3, padding: 12 }}>
                            <span className="m3-body-xs m3-muted">服务端</span>
                            <span className="m3-title-sm">{progressPositionLabel(conflict.current)}</span>
                            <span className="m3-body-xs m3-muted">
                              {progressPositionMeta(conflict.current)}
                            </span>
                          </div>
                          <div className="m3-surface-box m3-stack" style={{ gap: 3, padding: 12 }}>
                            <span className="m3-body-xs m3-muted">Kindle</span>
                            <span className="m3-title-sm">{progressPositionLabel(conflict.candidate)}</span>
                            <span className="m3-body-xs m3-muted">
                              {progressPositionMeta(conflict.candidate)}
                            </span>
                          </div>
                        </div>
                        <div className="m3-row" style={{ justifyContent: 'flex-end' }}>
                          <M3eButton
                            variant="outlined"
                            size="extra-small"
                            type="button"
                            loading={serverBusy}
                            disabled={Boolean(busy)}
                            data-tone="neutral"
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented || Boolean(busy) || serverBusy) return
                              void resolveConflict(conflict, 'server')
                            }}
                          >
                            <M3eLoadingIndicator slot="loading-indicator" />
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="check" size={14} />}
                            </span>
                            保留服务端
                          </M3eButton>
                          <M3eButton
                            variant="filled"
                            size="extra-small"
                            type="button"
                            loading={kindleBusy}
                            disabled={Boolean(busy)}
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented || Boolean(busy) || kindleBusy) return
                              void resolveConflict(conflict, 'kindle')
                            }}
                          >
                            <M3eLoadingIndicator slot="loading-indicator" />
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="download" size={14} />}
                            </span>
                            使用 Kindle
                          </M3eButton>
                        </div>
                      </div>
                    </div>
                  </M3eCard>
                )
              })}
            </div>
          )}
        </div>
      )}

      {activeTab === 'publish' && (
        <div className="m3-stack">
          {autoStatusLoading && !autoStatus ? (
            <div className="m3-row" style={{ justifyContent: 'center', padding: '24px 0' }}>
              <M3eLoadingIndicator
                variant="uncontained"
                aria-label="Loading"
                className="m3-loading-indicator"
                style={
                  {
                    '--m3e-loading-indicator-active-indicator-size': '22px',
                    '--m3e-loading-indicator-container-size': '22px',
                    width: '22px',
                    height: '22px',
                    flexShrink: 0,
                  } as CSSProperties
                }
              />
            </div>
          ) : autoStatus ? (
            <M3eCard
              variant="outlined"
              aria-live="polite"
              className="m3-card m3-card-outlined"
              style={{ '--legado-card-padding': '14px' } as CSSProperties}
            >
              <div className="m3-card-body">
                <div className="m3-stack m3-gap-2-5">
                  <div className="m3-between">
                    <div className="m3-row m3-gap-2-5">
                      <Icon name="activity" size={18} />
                      <div className="m3-stack m3-gap-0-5">
                        <span className="m3-title-sm">{autoPublishStateLabel(autoStatus)}</span>
                        {autoPublishStateHint(autoStatus) && (
                          <span className="m3-body-xs m3-muted">{autoPublishStateHint(autoStatus)}</span>
                        )}
                      </div>
                    </div>
                    <span
                      className={[
                        'm3-tag',
                        'm3-tag-' + 'tonal',
                        'm3-tag-' + (autoStatus.enabled ? 'success' : 'neutral'),
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span className="m3-tag-label">{autoStatus.enabled ? '自动' : '关闭'}</span>
                    </span>
                  </div>

                  {autoStatus.blockers.length > 0 && (
                    <div className="m3-stack m3-gap-2">
                      {autoStatus.blockers.map(blocker => (
                        <div
                          key={blocker.book_id}
                          className="m3-surface-box m3-stack"
                          style={{ gap: 6, padding: 12 }}
                        >
                          <div className="m3-between">
                            <span className="m3-body-sm m3-truncate m3-medium">{blocker.title}</span>
                            <span className="m3-body-xs m3-muted m3-shrink-0">
                              {autoBlockerStateLabel(blocker.state)}
                              {blocker.total_chapters > 0
                                ? ` · ${blocker.cached_chapters}/${blocker.total_chapters}`
                                : ''}
                            </span>
                          </div>
                          {blocker.total_chapters > 0 && (
                            <M3eLinearProgressIndicator
                              variant="wavy"
                              mode="determinate"
                              value={autoBlockerProgress(blocker)}
                              max={100}
                              style={{ width: '100%' }}
                            />
                          )}
                          {blocker.last_error && (
                            <span className="m3-body-xs" style={{ color: 'var(--md-sys-color-error)' }}>
                              {blocker.last_error}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {(autoStatus.last_published_at || autoStatus.last_error) && (
                    <div className="m3-row-wrap m3-gap-3">
                      {autoStatus.last_published_at && (
                        <span className="m3-body-xs m3-muted">
                          上次上架 {formatSeen(autoStatus.last_published_at)}
                        </span>
                      )}
                      {autoStatus.last_error && (
                        <span className="m3-body-xs" style={{ color: 'var(--md-sys-color-error)' }}>
                          {autoStatus.last_error}
                        </span>
                      )}
                    </div>
                  )}

                  {autoStatus.enabled &&
                    autoStatus.blockers.length === 0 &&
                    (autoStatus.state === 'waiting' || autoStatus.state === 'failed') && (
                      <div className="m3-row" style={{ justifyContent: 'flex-end' }}>
                        <M3eButton
                          variant="filled"
                          size="extra-small"
                          type="button"
                          loading={autoRetrying}
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented || autoRetrying) return
                            void retryAutoPublish()
                          }}
                        >
                          <M3eLoadingIndicator slot="loading-indicator" />
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="upload" size={14} />}
                          </span>
                          {autoRetrying ? '请求中…' : '立即上架'}
                        </M3eButton>
                      </div>
                    )}
                </div>
              </div>
            </M3eCard>
          ) : null}

          {draftLoading ? (
            <div className="m3-row" style={{ justifyContent: 'center', padding: '24px 0' }}>
              <M3eLoadingIndicator
                variant="uncontained"
                aria-label="Loading"
                className="m3-loading-indicator"
                style={
                  {
                    '--m3e-loading-indicator-active-indicator-size': '22px',
                    '--m3e-loading-indicator-container-size': '22px',
                    width: '22px',
                    height: '22px',
                    flexShrink: 0,
                  } as CSSProperties
                }
              />
            </div>
          ) : !draft ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="alert" size={22} />}</div>
                  <div className="m3-empty-title">{'无法读取待上架改动'}</div>
                </div>
              </div>
            </M3eCard>
          ) : draft.changes.length === 0 ? (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="checkCircle" size={22} />}</div>
                  <div className="m3-empty-title">
                    {
                      <span>
                        已上架书架已是最新
                        {(autoStatus?.last_published_at || lastPublication) && (
                          <span className="m3-body-xs m3-muted" style={{ display: 'block', marginTop: 4 }}>
                            {formatSeen(autoStatus?.last_published_at ?? lastPublication?.published_at)}
                          </span>
                        )}
                      </span>
                    }
                  </div>
                </div>
              </div>
            </M3eCard>
          ) : (
            <M3eCard
              variant="outlined"
              className="m3-card m3-card-outlined"
              style={{ '--legado-card-padding': '14px' } as CSSProperties}
            >
              <div className="m3-card-body">
                <div className="m3-stack">
                  <div className="m3-between">
                    <span className="m3-title-sm">待上架改动</span>
                    <span className="m3-tag m3-tag-tonal m3-tag-primary">
                      <span className="m3-tag-label">{draft.changes.length} 项</span>
                    </span>
                  </div>

                  <div className="m3-stack m3-gap-1-5">
                    {draft.changes.map(change => (
                      <div
                        key={`${change.operation}:${change.book_id}`}
                        className="m3-surface-box m3-row"
                        style={{ padding: '8px 12px' }}
                      >
                        <span
                          className={[
                            'm3-tag',
                            'm3-tag-' + 'tonal',
                            'm3-tag-' + draftOperationTone(change.operation),
                            'm3-tag-xs',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        >
                          <span className="m3-tag-label">{draftOperationLabel(change.operation)}</span>
                        </span>
                        <span className="m3-body-sm m3-truncate m3-medium">{change.title}</span>
                      </div>
                    ))}
                  </div>

                  <div className="m3-card m3-collapse-card">
                    <details className="m3-collapse">
                      <summary className="m3-collapse-summary">
                        <span className="m3-collapse-label">{'手动上架'}</span>
                        <span className="m3-collapse-chevron" aria-hidden="true">
                          <Icon name="chevronDown" size={18} />
                        </span>
                      </summary>
                      <hr className="m3-divider-hr" />
                      <div className="m3-collapse-body">
                        <M3eButton
                          variant="outlined"
                          size="extra-small"
                          type="button"
                          loading={publishing}
                          disabled={publishing || autoStatus?.state === 'publishing'}
                          data-tone="neutral"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (
                              e.defaultPrevented ||
                              publishing ||
                              autoStatus?.state === 'publishing' ||
                              publishing
                            )
                              return
                            void publishDraft()
                          }}
                        >
                          <M3eLoadingIndicator slot="loading-indicator" />
                          <span slot="icon" className="m3-slot-icon">
                            {<Icon name="upload" size={14} />}
                          </span>
                          {publishing ? '上架中…' : '立即上架当前改动'}
                        </M3eButton>
                      </div>
                    </details>
                  </div>
                </div>
              </div>
            </M3eCard>
          )}
        </div>
      )}
    </div>
  )

  return content
}

type M3TagTone = 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error' | 'neutral' | 'comic' | 'audio'
