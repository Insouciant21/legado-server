import type { DeviceTaskTab } from '../../appRoutes'
import { KindleDevicesModal } from '../../KindleDevicesModal'

export default function DevicesPage({
  tab,
  onTabChange,
  onOpenShelf,
  onShelfTaskCountChange,
}: {
  tab?: DeviceTaskTab
  onTabChange?: (tab: DeviceTaskTab) => void
  onOpenShelf?: () => void
  onShelfTaskCountChange?: (count: number) => void
}) {
  return (
    <main className="devices-page">
      <KindleDevicesModal
        tab={tab}
        onTabChange={onTabChange}
        onOpenShelf={onOpenShelf}
        onShelfTaskCountChange={onShelfTaskCountChange}
      />
    </main>
  )
}
