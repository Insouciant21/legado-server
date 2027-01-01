import { M3eIcon } from '@m3e/react/icon'
import { lazy, Suspense } from 'react'
import type { CSSProperties } from 'react'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { StatusPill } from '../../ui/EntityPrimitives'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import type { DeviceTaskTab, SettingsTab } from '../../appRoutes'
import type { SourceSummary } from '../../api'
import '../../icons'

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
    <div className="m3-stack" style={{ gap: 24 }}>
      <div className="lgw-view-toolbar lgw-settings-tabs-toolbar">
        <div className="lgw-view-toolbar-left">
          <M3eSegmentedButton aria-label="设置分区" hideSelectionIndicator>
            <M3eButtonSegment
              checked={tab === 'sources'}
              onClick={() => { if (tab !== 'sources') onTabChange('sources') }}
            >
              <M3eIcon slot="icon" variant="rounded" name="sensors" />
              书源
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={tab === 'rss'}
              onClick={() => { if (tab !== 'rss') onTabChange('rss') }}
            >
              <M3eIcon slot="icon" variant="rounded" name="rss_feed" />
              订阅源
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={tab === 'devices'}
              onClick={() => { if (tab !== 'devices') onTabChange('devices') }}
            >
              <M3eIcon slot="icon" variant="rounded" name="devices" />
              设备与任务
            </M3eButtonSegment>
          </M3eSegmentedButton>
        </div>
        {taskCount > 0 && (
          <StatusPill tone="primary">设备任务 {taskCount}</StatusPill>
        )}
      </div>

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
