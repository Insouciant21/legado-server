import { useMemo, useState } from 'react'
import { api, ApiRequestError, type KindleCacheTaskItem } from '../../api'
import { Icon } from '../../icons'
import { isLocalBook } from '../../localBook'
import { kindleRealtimeStore } from '../../kindleRealtimeStore'
import { toast } from '../../Toast'
import {
  M3Button,
  M3Card,
  M3ChipSet,
  M3EmptyState,
  M3Progress,
  M3Spinner,
  M3Tag,
  type M3TagTone,
} from '../../ui/m3'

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
        <M3Spinner size={24} />
        <div className="m3-body-sm m3-muted">正在加载缓存任务…</div>
      </div>
    )
  }

  if (tasks.length === 0) {
    return (
      <M3EmptyState
        icon={<Icon name={hasLoadError ? 'alert' : 'checkCircle'} size={22} />}
        title={hasLoadError ? '缓存任务加载失败' : '当前没有进行中或异常的缓存任务'}
        action={onOpenShelf ? (
          <M3Button size="sm" variant="tonal" icon={<Icon name="library" size={15} />} onClick={onOpenShelf}>
            前往书架
          </M3Button>
        ) : undefined}
      />
    )
  }

  return (
    <div className="m3-stack">
      {actionError && (
        <div className="m3-body-sm" style={{ color: 'var(--mtrl-sys-color-error)' }}>{actionError}</div>
      )}
      <div className="m3-between m3-wrap m3-gap-2">
        <div className="m3-row-wrap m3-gap-1-5">
          <M3ChipSet
            selection="single"
            selectionRequired
            aria-label="筛选缓存任务"
            items={[
              { key: 'all', label: `全部 (${tasks.length})`, variant: 'filter', selected: filter === 'all', onClick: () => setFilter('all') },
              { key: 'active', label: `进行中 (${activeCount})`, variant: 'filter', selected: filter === 'active', onClick: () => setFilter('active') },
              { key: 'issues', label: `异常/暂停 (${issueCount})`, variant: 'filter', selected: filter === 'issues', onClick: () => setFilter('issues') },
            ]}
          />
          {isOfflineSnapshot && (
            <M3Tag tone="warning" size="xs">离线快照（只读）</M3Tag>
          )}
        </div>
        {onOpenShelf && (
          <M3Button size="xs" variant="text" endIcon={<Icon name="arrowRight" size={14} />} onClick={onOpenShelf}>
            前往书架
          </M3Button>
        )}
      </div>

      {filteredTasks.length === 0 ? (
        <M3EmptyState
          icon={<Icon name="checkCircle" size={20} />}
          title={filter === 'active' ? '当前没有进行中的缓存任务' : '当前没有异常或已暂停的任务'}
        />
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
              <M3Card key={key} variant="outlined" className="m3-cache-task-card">
                <div className="m3-stack" style={{ gap: 10, minWidth: 0 }}>
                  <div className="m3-between" style={{ alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                    <div className="m3-stack" style={{ gap: 4, minWidth: 0, flex: '1 1 200px' }}>
                      <div className="m3-row-wrap m3-gap-1-5">
                        <span className="m3-body-md m3-truncate m3-strong">
                          {item.name}
                        </span>
                        <M3Tag tone={meta.tone} size="xs">{meta.label}</M3Tag>
                        {kindLabel && <M3Tag tone="neutral" size="xs">{kindLabel}</M3Tag>}
                      </div>
                      {item.author && (
                        <span className="m3-body-xs m3-muted m3-truncate">{item.author}</span>
                      )}
                    </div>

                    <div className="m3-row" style={{ gap: 6, flexShrink: 0 }}>
                      {isActiveTask ? (
                        <M3Button
                          size="xs"
                          variant="outlined"
                          tone="neutral"
                          loading={isBusy}
                          disabled={Boolean(busyKey) || isOfflineSnapshot}
                          icon={<Icon name={isNovel ? 'pause' : 'stop'} size={13} />}
                          onClick={() => void handlePause(item)}
                        >
                          {isNovel ? '暂停' : '取消'}
                        </M3Button>
                      ) : (
                        <M3Button
                          size="xs"
                          variant="tonal"
                          loading={isBusy}
                          disabled={Boolean(busyKey) || isOfflineSnapshot}
                          icon={<Icon name="play" size={13} />}
                          onClick={() => void handleRetry(item)}
                        >
                          {item.cacheState === 'paused' && isNovel ? '继续' : '重试'}
                        </M3Button>
                      )}
                    </div>
                  </div>

                  <div className="m3-stack m3-gap-1-5">
                    <div className="m3-between">
                      <span className="m3-body-xs m3-muted">
                        已缓存 {item.cachedChapters} / {total > 0 ? total : '?'} 章
                      </span>
                      <span className="m3-body-xs m3-muted">
                        {total > 0 ? `${pct}%` : (isActiveTask ? '准备中' : '—')}
                      </span>
                    </div>
                    <M3Progress
                      value={indeterminate ? undefined : pct}
                      max={100}
                      indeterminate={indeterminate}
                      shape={isActiveTask ? 'wavy' : 'flat'}
                      style={{ width: '100%' }}
                    />
                  </div>

                  {item.cacheError && (
                    <span
                      className="m3-body-xs"
                      style={{
                        color: 'var(--mtrl-sys-color-error)',
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-word',
                      }}
                    >
                      {item.cacheError}
                    </span>
                  )}
                </div>
              </M3Card>
            )
          })}
        </div>
      )}
    </div>
  )
}
