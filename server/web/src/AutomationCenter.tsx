import { M3eCard } from '@m3e/react/card'
import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { useMemo } from 'react'
import { M3eButton } from '@m3e/react/button'
import {
  type BookshelfItem,
  type BookshelfRefreshStatus,
  type KindleAutoPublishStatus,
} from './api'
import type { DeviceTaskTab } from './appRoutes'
import './icons'
import { useKindleAutoStatus } from './kindleRealtimeStore'

type AutomationCenterProps = {
  items: BookshelfItem[]
  refreshStatus: BookshelfRefreshStatus | null
  onOpenBook: (item: BookshelfItem) => void
  onOpenTasks: (section?: DeviceTaskTab) => void
}

function autoStatusLabel(status: KindleAutoPublishStatus | null): { text: string; tone: M3TagTone } | null {
  if (!status || !status.enabled || status.state === 'disabled') return null
  if (status.state === 'publishing') {
    return { text: status.current_book_title ? `上架中 · ${status.current_book_title}` : '正在上架 Kindle', tone: 'primary' }
  }
  if (status.state === 'caching') {
    return { text: `等待缓存 · ${status.blockers.length} 本`, tone: 'primary' }
  }
  if (status.state === 'waiting') {
    return { text: status.current_book_title ? `待上架 · ${status.current_book_title}` : '等待上架', tone: 'primary' }
  }
  if (status.state === 'blocked' || status.state === 'failed') {
    return { text: status.state === 'blocked' ? '自动上架阻塞' : '自动上架失败', tone: 'error' }
  }
  return null
}

export function AutomationCenter({
  items,
  refreshStatus,
  onOpenBook,
  onOpenTasks,
}: AutomationCenterProps) {
  const autoStatus = useKindleAutoStatus()

  const cacheTasks = useMemo(() => items.filter(item => item.cacheState === 'pending' || item.cacheState === 'caching'), [items])
  const cacheIssueItems = useMemo(
    () => items.filter(item => item.cacheState === 'failed' || item.cacheState === 'paused'),
    [items],
  )
  const hasCacheListItems = cacheTasks.length > 0 || cacheIssueItems.length > 0
  const problemItems = useMemo(
    () => items.filter(item => item.cacheState === 'failed' || item.cacheState === 'paused' || item.updateError),
    [items],
  )
  const refreshActive = refreshStatus?.state === 'running'
  const kindleBadge = autoStatusLabel(autoStatus)

  const hasActivity =
    cacheTasks.length > 0 ||
    problemItems.length > 0 ||
    refreshActive ||
    Boolean(kindleBadge)

  if (!hasActivity) return null

  return (
    <M3eCard variant="outlined" className="m3-card">
      <div slot="content" className="m3-stack m3-gap-2-5" aria-label="后台任务">
        <div className="m3-between m3-wrap m3-gap-2">
          <div className="m3-row-wrap">
            {cacheTasks.length > 0 && (
              <M3eButton
                variant="tonal"
                size="extra-small"
                type="button"
                title={`缓存中 ${cacheTasks.length} 本 · ${cacheTasks[0].name} (${cacheTasks[0].cachedChapters}/${cacheTasks[0].totalChapters || '?'})`}
                className="m3-btn m3-btn-xs m3-cache-task-button"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onOpenTasks('cache')
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<M3eIcon variant="rounded" name="cloud_download" />}
                </span>
                <span className="m3-cache-task-label">
                  <span className="m3-cache-task-name">
                    缓存中 {cacheTasks.length} 本 · {cacheTasks[0].name}
                  </span>
                  <span className="m3-cache-task-progress">
                    ({cacheTasks[0].cachedChapters}/{cacheTasks[0].totalChapters || '?'})
                  </span>
                </span>
              </M3eButton>
            )}
            {refreshActive && (
              <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">
                <span className="m3-tag-icon">{<M3eIcon variant="rounded" name="refresh" className="spin" />}</span>
                目录刷新 {refreshStatus?.completed ?? 0}/{refreshStatus?.total ?? 0}
              </M3eBadge>
            )}
            {kindleBadge && (
              <M3eBadge
                className={['m3-tag', 'm3-tag-' + 'tonal', 'm3-tag-' + kindleBadge.tone, 'm3-automation-tag']
                  .filter(Boolean)
                  .join(' ')}
                title={kindleBadge.text}
              >{kindleBadge.text}</M3eBadge>
            )}
          </div>

          {(hasCacheListItems || kindleBadge) && (
            <M3eButton
              variant="text"
              size="extra-small"
              type="button"
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented) return
                onOpenTasks(hasCacheListItems ? 'cache' : 'publish')
              }}
            >
              {hasCacheListItems ? '任务列表' : '设备与任务'}
              <span slot="trailing-icon" className="m3-slot-icon m3-btn-end-icon">
                {<M3eIcon variant="rounded" name="arrow_forward" />}
              </span>
            </M3eButton>
          )}
        </div>

        {problemItems.length > 0 && (
          <div className="m3-row-wrap" style={{ rowGap: 18, columnGap: 6 }}>
            <M3eBadge className="m3-tag m3-tag-tonal m3-tag-error">
              <span className="m3-tag-icon">{<M3eIcon variant="rounded" name="warning" />}</span>
              {problemItems.length} 本异常
            </M3eBadge>
            {problemItems.slice(0, 4).map(item => (
              <M3eButton
                key={`${item.sourceId}\u0000${item.bookUrl}`}
                variant="outlined"
                size="extra-small"
                type="button"
                title={item.name}
                data-tone="neutral"
                className="m3-btn m3-btn-xs m3-automation-problem-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onOpenBook(item)
                }}
              >
                <span className="m3-truncate">{item.name}</span>
              </M3eButton>
            ))}
            {problemItems.length > 4 && <span className="m3-body-xs m3-muted">+{problemItems.length - 4}</span>}
          </div>
        )}
      </div>
    </M3eCard>
  )
}

type M3TagTone = 'primary' | 'secondary' | 'tertiary' | 'success' | 'warning' | 'error' | 'neutral' | 'comic' | 'audio'
