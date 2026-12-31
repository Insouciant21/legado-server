import { useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { api, ApiRequestError, type KindleCacheTaskItem } from '../../api'
import { Icon } from '../../icons'
import { isLocalBook } from '../../localBook'
import { kindleRealtimeStore } from '../../kindleRealtimeStore'
import { toast } from '../../Toast'

type CacheFilter = 'all' | 'active' | 'issues'

type Props = {
  tasks: KindleCacheTaskItem[]
  loading: boolean
  isOfflineSnapshot: boolean
  onOpenShelf?: () => void
  onRequestRefresh: () => void
  hasLoadError?: boolean
}

const STATE_ORDER: Record<string, number> = {
  caching: 0,
  pending: 1,
  failed: 2,
  paused: 3,
}

function isLocalEntry(item: KindleCacheTaskItem): boolean {
  return item.bookKind === 'local' || isLocalBook(item)
}

export function isCacheTaskItem(item: KindleCacheTaskItem): boolean {
  if (isLocalEntry(item)) return false
  return item.cacheState === 'pending' ||
    item.cacheState === 'caching' ||
    item.cacheState === 'paused' ||
    item.cacheState === 'failed'
}

function isActiveTaskItem(item: KindleCacheTaskItem): boolean {
  return item.cacheState === 'pending' || item.cacheState === 'caching'
}

function isNovelItem(item: KindleCacheTaskItem): boolean {
  return !item.bookKind || item.bookKind === 'novel'
}

function taskKey(item: KindleCacheTaskItem): string {
  return `${item.sourceId}\u0000${item.bookUrl}`
}

function statusMeta(item: KindleCacheTaskItem): { label: string; tone: M3TagTone } {
  if (item.cacheState === 'caching') return { label: '缓存中', tone: 'primary' }
  if (item.cacheState === 'pending') return { label: '排队中', tone: 'primary' }
  if (item.cacheState === 'failed') return { label: '缓存中断', tone: 'error' }
  if (item.cacheState === 'paused') return { label: '已暂停', tone: 'warning' }
  return { label: item.cacheState, tone: 'neutral' }
}

function bookKindLabel(bookKind?: string): string | null {
  if (bookKind === 'comic') return '漫画'
  if (bookKind === 'audio') return '有声'
  return null
}

function progressPercent(item: KindleCacheTaskItem): number {
  const total = item.totalChapters || item.catalogChapters || 0
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((item.cachedChapters / total) * 100)))
}

export function CacheTasksPanel({
  tasks: sourceTasks,
  loading,
  isOfflineSnapshot,
  onOpenShelf,
  onRequestRefresh,
  hasLoadError = false,
}: Props) {
  const [actionError, setActionError] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [filter, setFilter] = useState<CacheFilter>('all')

  const tasks = useMemo(() => {
    return sourceTasks
      .filter(isCacheTaskItem)
      .sort((a, b) => {
        const orderDiff = (STATE_ORDER[a.cacheState] ?? 9) - (STATE_ORDER[b.cacheState] ?? 9)
        if (orderDiff !== 0) return orderDiff
        return a.name.localeCompare(b.name, 'zh-CN')
      })
  }, [sourceTasks])

  const activeCount = useMemo(() => tasks.filter(isActiveTaskItem).length, [tasks])
  const issueCount = tasks.length - activeCount

  const filteredTasks = useMemo(() => {
    if (filter === 'active') return tasks.filter(isActiveTaskItem)
    if (filter === 'issues') return tasks.filter(item => !isActiveTaskItem(item))
    return tasks
  }, [filter, tasks])

  const handlePause = async (item: KindleCacheTaskItem) => {
    if (isOfflineSnapshot || isLocalEntry(item) || busyKey) return
    const key = taskKey(item)
    setBusyKey(key)
    setActionError('')
    try {
      const novel = isNovelItem(item)
      if (novel) {
        await api.pauseBookCache(item.sourceId, item.bookUrl)
        toast.info(`已暂停《${item.name}》的缓存任务`)
      } else {
        await api.cancelBookCache(item.sourceId, item.bookUrl)
        toast.info(`已取消《${item.name}》的缓存任务`)
      }
      if (!kindleRealtimeStore.getSnapshot().connected) onRequestRefresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : (isNovelItem(item) ? '暂停缓存失败' : '取消缓存失败')
      setActionError(message)
      toast.error(message)
      if (err instanceof ApiRequestError && (err.status === 400 || err.status === 404)) {
        onRequestRefresh()
      }
    } finally {
      setBusyKey(prev => (prev === key ? '' : prev))
    }
  }

  const handleRetry = async (item: KindleCacheTaskItem) => {
    if (isOfflineSnapshot || isLocalEntry(item) || busyKey) return
    const key = taskKey(item)
    setBusyKey(key)
    setActionError('')
    try {
      const novel = isNovelItem(item)
      const result = novel
        ? await api.retryBookCache(item.sourceId, item.bookUrl)
        : await api.cacheBookshelfBook(item.sourceId, item.bookUrl)

      if (result?.status === 'prefetch_disabled') {
        const msg = '该媒体预取功能已关闭'
        setActionError(msg)
        toast.warning(msg)
        onRequestRefresh()
        return
      }
      if (result?.status === 'nothing_to_prefetch') {
        const msg = '当前没有可预取的章节'
        toast.info(msg)
        onRequestRefresh()
        return
      }

      toast.success(`已重新加入缓存队列：《${item.name}》`)
      if (!kindleRealtimeStore.getSnapshot().connected) onRequestRefresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : '重试缓存失败'
      setActionError(message)
      toast.error(message)
      if (err instanceof ApiRequestError && (err.status === 400 || err.status === 404)) {
        onRequestRefresh()
      }
    } finally {
      setBusyKey(prev => (prev === key ? '' : prev))
    }
  }

  if (loading && tasks.length === 0) {
    return (
      <div className="m3-empty" style={{ minHeight: 160 }}>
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
        <div className="m3-body-sm m3-muted">正在加载缓存任务…</div>
      </div>
    )
  }

  if (tasks.length === 0) {
    return (
      <M3eCard variant="filled" className="m3-card m3-empty-card">
        <div className="m3-card-body m3-empty-card-body">
          <div className="m3-empty">
            <div className="m3-empty-icon">
              {<Icon name={hasLoadError ? 'alert' : 'checkCircle'} size={22} />}
            </div>
            <div className="m3-empty-title">
              {hasLoadError ? '缓存任务加载失败' : '当前没有进行中或异常的缓存任务'}
            </div>
            <div className="m3-empty-action">
              {onOpenShelf ? (
                <M3eButton
                  variant="tonal"
                  size="small"
                  type="button"
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    onOpenShelf?.()
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="library" size={15} />}
                  </span>
                  前往书架
                </M3eButton>
              ) : undefined}
            </div>
          </div>
        </div>
      </M3eCard>
    )
  }

  return (
    <div className="m3-stack">
      {actionError && (
        <div className="m3-body-sm" style={{ color: 'var(--md-sys-color-error)' }}>
          {actionError}
        </div>
      )}
      <div className="m3-between m3-wrap m3-gap-2">
        <div className="m3-row-wrap m3-gap-1-5">
          <div role="group" className="m3-chip-set-inline" aria-label="筛选缓存任务">
            {[
              {
                key: 'all',
                label: `全部 (${tasks.length})`,
                selected: filter === 'all',
                onClick: () => setFilter('all'),
              },
              {
                key: 'active',
                label: `进行中 (${activeCount})`,
                selected: filter === 'active',
                onClick: () => setFilter('active'),
              },
              {
                key: 'issues',
                label: `异常/暂停 (${issueCount})`,
                selected: filter === 'issues',
                onClick: () => setFilter('issues'),
              },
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
          {isOfflineSnapshot && (
            <span className="m3-tag m3-tag-tonal m3-tag-warning m3-tag-xs">
              <span className="m3-tag-label">离线快照（只读）</span>
            </span>
          )}
        </div>
        {onOpenShelf && (
          <M3eButton
            variant="text"
            size="extra-small"
            type="button"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              onOpenShelf?.()
            }}
          >
            前往书架
            <span slot="trailing-icon" className="m3-slot-icon m3-btn-end-icon">
              {<Icon name="arrowRight" size={14} />}
            </span>
          </M3eButton>
        )}
      </div>

      {filteredTasks.length === 0 ? (
        <M3eCard variant="filled" className="m3-card m3-empty-card">
          <div className="m3-card-body m3-empty-card-body">
            <div className="m3-empty">
              <div className="m3-empty-icon">{<Icon name="checkCircle" size={20} />}</div>
              <div className="m3-empty-title">
                {filter === 'active' ? '当前没有进行中的缓存任务' : '当前没有异常或已暂停的任务'}
              </div>
            </div>
          </div>
        </M3eCard>
      ) : (
        <div className="m3-stack m3-gap-2-5">
          {filteredTasks.map(item => {
            const key = taskKey(item)
            const meta = statusMeta(item)
            const kindLabel = bookKindLabel(item.bookKind)
            const total = item.totalChapters || item.catalogChapters || 0
            const pct = progressPercent(item)
            const isActiveTask = isActiveTaskItem(item)
            const isNovel = isNovelItem(item)
            const isBusy = busyKey === key
            const indeterminate = isActiveTask && total <= 0

            return (
              <M3eCard key={key} variant="outlined" className="m3-card m3-card-outlined m3-cache-task-card">
                <div className="m3-card-body">
                  <div className="m3-stack" style={{ gap: 10, minWidth: 0 }}>
                    <div
                      className="m3-between"
                      style={{ alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}
                    >
                      <div className="m3-stack" style={{ gap: 4, minWidth: 0, flex: '1 1 200px' }}>
                        <div className="m3-row-wrap m3-gap-1-5">
                          <span className="m3-body-md m3-truncate m3-strong">{item.name}</span>
                          <span
                            className={['m3-tag', 'm3-tag-' + 'tonal', 'm3-tag-' + meta.tone, 'm3-tag-xs']
                              .filter(Boolean)
                              .join(' ')}
                          >
                            <span className="m3-tag-label">{meta.label}</span>
                          </span>
                          {kindLabel && (
                            <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                              <span className="m3-tag-label">{kindLabel}</span>
                            </span>
                          )}
                        </div>
                        {item.author && (
                          <span className="m3-body-xs m3-muted m3-truncate">{item.author}</span>
                        )}
                      </div>

                      <div className="m3-row" style={{ gap: 6, flexShrink: 0 }}>
                        {isActiveTask ? (
                          <M3eButton
                            variant="outlined"
                            size="extra-small"
                            type="button"
                            loading={isBusy}
                            disabled={Boolean(busyKey) || isOfflineSnapshot}
                            data-tone="neutral"
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented || Boolean(busyKey) || isOfflineSnapshot || isBusy)
                                return
                              void handlePause(item)
                            }}
                          >
                            <M3eLoadingIndicator slot="loading-indicator" />
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name={isNovel ? 'pause' : 'stop'} size={13} />}
                            </span>
                            {isNovel ? '暂停' : '取消'}
                          </M3eButton>
                        ) : (
                          <M3eButton
                            variant="tonal"
                            size="extra-small"
                            type="button"
                            loading={isBusy}
                            disabled={Boolean(busyKey) || isOfflineSnapshot}
                            className="m3-btn m3-btn-xs"
                            onClick={e => {
                              if (e.defaultPrevented || Boolean(busyKey) || isOfflineSnapshot || isBusy)
                                return
                              void handleRetry(item)
                            }}
                          >
                            <M3eLoadingIndicator slot="loading-indicator" />
                            <span slot="icon" className="m3-slot-icon">
                              {<Icon name="play" size={13} />}
                            </span>
                            {item.cacheState === 'paused' && isNovel ? '继续' : '重试'}
                          </M3eButton>
                        )}
                      </div>
                    </div>

                    <div className="m3-stack m3-gap-1-5">
                      <div className="m3-between">
                        <span className="m3-body-xs m3-muted">
                          已缓存 {item.cachedChapters} / {total > 0 ? total : '?'} 章
                        </span>
                        <span className="m3-body-xs m3-muted">
                          {total > 0 ? `${pct}%` : isActiveTask ? '准备中' : '—'}
                        </span>
                      </div>
                      <M3eLinearProgressIndicator
                        variant={(isActiveTask ? 'wavy' : 'flat') === 'flat' ? 'flat' : 'wavy'}
                        mode={indeterminate ? 'indeterminate' : 'determinate'}
                        value={indeterminate ? undefined : pct}
                        max={100}
                        style={Object.assign({ width: '100%' } as CSSProperties, { width: '100%' })}
                      />
                    </div>

                    {item.cacheError && (
                      <span
                        className="m3-body-xs"
                        style={{
                          color: 'var(--md-sys-color-error)',
                          overflowWrap: 'anywhere',
                          wordBreak: 'break-word',
                        }}
                      >
                        {item.cacheError}
                      </span>
                    )}
                  </div>
                </div>
              </M3eCard>
            )
          })}
        </div>
      )}
    </div>
  )
}

type M3TagTone = 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error' | 'neutral' | 'comic' | 'audio'
