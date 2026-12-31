import { lazy, Suspense, useEffect, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eCard } from '@m3e/react/card'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import type { DeviceTaskTab, SettingsTab } from '../../appRoutes'
import type { SourceSummary } from '../../api'
import { Icon } from '../../icons'

const SourcesPage = lazy(() => import('../sources/SourcesPage'))
const RssSourcesPanel = lazy(() => import('../rss/RssSourcesPanel'))
const DevicesPage = lazy(() => import('../devices/DevicesPage'))

type Props = {
  tab: SettingsTab
  onTabChange: (tab: SettingsTab) => void
  deviceTab?: DeviceTaskTab
  onDeviceTabChange?: (tab: DeviceTaskTab) => void
  onOpenShelf?: () => void
  onShelfTaskCountChange?: (count: number) => void
  selectedSource: SourceSummary | null
  onSelectSource: (source: SourceSummary | null) => void
  onSourcesChange: (sources: SourceSummary[]) => void
  selectedRssSourceId?: string | null
  onSelectRssSourceId?: (id: string | null) => void
  taskCount?: number
}

export default function SettingsPage({
  tab,
  onTabChange,
  deviceTab,
  onDeviceTabChange,
  onOpenShelf,
  onShelfTaskCountChange,
  selectedSource,
  onSelectSource,
  onSourcesChange,
  selectedRssSourceId,
  onSelectRssSourceId,
  taskCount = 0,
}: Props) {
  const [isCompact, setIsCompact] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 839px)').matches : false,
  )
  const [isTiny, setIsTiny] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 419px)').matches : false,
  )

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 839px)')
    const mqTiny = window.matchMedia('(max-width: 419px)')
    const onChange = () => {
      setIsCompact(mq.matches)
      setIsTiny(mqTiny.matches)
    }
    mq.addEventListener('change', onChange)
    mqTiny.addEventListener('change', onChange)
    return () => {
      mq.removeEventListener('change', onChange)
      mqTiny.removeEventListener('change', onChange)
    }
  }, [])

  const loadingFallback = (
    <div className="m3-empty-state" style={{ minHeight: 280 }}>
      <div className="m3-row m3-gap-2-5">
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
        <span className="m3-body-sm m3-muted">正在载入设置面板…</span>
      </div>
    </div>
  )

  return (
    <div className="m3-page m3-stack m3-gap-4">
      <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-settings-header-card">
        <div className="m3-card-body">
          <div className="m3-between m3-wrap">
            <div className="m3-row m3-gap-2-5">
              <Icon name="settings" size={20} />
              <div className="m3-stack m3-gap-0-5">
                <span className="m3-title-md">设置中心</span>
                <span className="m3-body-xs m3-muted">集中管理书源、订阅源与 Kindle 设备任务</span>
              </div>
              {taskCount > 0 && (
                <span className="m3-tag m3-tag-tonal m3-tag-primary">
                  <span className="m3-tag-label">设备任务 {taskCount}</span>
                </span>
              )}
            </div>
            <M3eSegmentedButton
              className={['m3-connected-group', isCompact && 'm3-connected-group-full']
                .filter(Boolean)
                .join(' ')}
              style={{ width: isCompact ? '100%' : undefined } as CSSProperties}
              aria-label="设置分区"
            >
              {(
                [
                  {
                    value: 'sources',
                    label: isTiny ? '书源' : '书源管理',
                    icon: isCompact ? undefined : <Icon name="source" size={16} />,
                  },
                  {
                    value: 'rss',
                    label: isTiny ? '订阅源' : '订阅源管理',
                    icon: isCompact ? undefined : <Icon name="rss" size={16} />,
                  },
                  {
                    value: 'devices',
                    label: isTiny ? '设备' : '设备与任务',
                    icon: isCompact ? undefined : <Icon name="device" size={16} />,
                  },
                ] as ReadonlyArray<{
                  value: SettingsTab
                  label: string
                  icon?: ReactNode
                  disabled?: boolean
                }>
              ).map(option => (
                <M3eButtonSegment
                  key={option.value}
                  value={option.value}
                  checked={option.value === tab}
                  disabled={option.disabled}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={() => {
                    if (option.disabled) return
                    if (option.value !== tab) {
                      onTabChange(option.value)
                    }
                  }}
                >
                  {option.icon ? <span slot="icon">{option.icon}</span> : null}
                  {option.label}
                </M3eButtonSegment>
              ))}
            </M3eSegmentedButton>
          </div>
        </div>
      </M3eCard>

      <Suspense fallback={loadingFallback}>
        {tab === 'sources' ? (
          <SourcesPage
            selected={selectedSource}
            onSelect={onSelectSource}
            onSourcesChange={onSourcesChange}
          />
        ) : tab === 'rss' ? (
          <RssSourcesPanel selectedId={selectedRssSourceId ?? null} onSelectId={onSelectRssSourceId} />
        ) : (
          <DevicesPage
            tab={deviceTab}
            onTabChange={onDeviceTabChange}
            onOpenShelf={onOpenShelf}
            onShelfTaskCountChange={onShelfTaskCountChange}
          />
        )}
      </Suspense>
    </div>
  )
}
