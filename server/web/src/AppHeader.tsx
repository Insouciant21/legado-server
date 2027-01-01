import { M3eIcon } from '@m3e/react/icon'
import { useEffect, useId, useRef, useState } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eFab } from '@m3e/react/fab'
import { M3eFabMenu, M3eFabMenuItem, M3eFabMenuTrigger } from '@m3e/react/fab-menu'
import { M3eHeading } from '@m3e/react/heading'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eMenu, M3eMenuGap, M3eMenuItem, M3eMenuTrigger } from '@m3e/react/menu'
import { M3eNavBar, M3eNavItem } from '@m3e/react/nav-bar'
import { M3eNavRail } from '@m3e/react/nav-rail'
import { M3eThemeIcon } from '@m3e/react/theme'
import { M3eTooltip } from '@m3e/react/tooltip'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { pathForPage, type AppPage } from './appRoutes'
import { confirmDialog } from './ConfirmDialog'
import { iconSymbols } from './icons'
import { useKindleAutoStatus } from './kindleRealtimeStore'
import { BookBrandMark } from './ui/EntityPrimitives'
import type { ReaderSettings } from './readerSettings'

const NAV_RAIL_EXPANDED_KEY = 'legado_nav_rail_expanded'

function readRailExpanded(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const preference = window.localStorage.getItem(NAV_RAIL_EXPANDED_KEY)
    if (preference === '1' || preference === '0') return preference === '1'
  } catch {
    // Use the viewport default when storage is unavailable.
  }
  return window.innerWidth >= 1280
}

export interface AppHeaderProps {
  page: AppPage
  settings: ReaderSettings
  searching?: boolean
  shelfTaskCount?: number
  settingsTaskCount?: number
  onSettingsTaskCountChange?: (count: number) => void
  onSettingsChange: (next: ReaderSettings) => void
  onNavigate: (page: AppPage) => void
  onOpenConfigImport: () => void
  onLogout: () => void
  children?: ReactNode
}

export const APP_THEMES: ReadonlyArray<{ id: ReaderSettings['theme']; name: string; key: string; seed: string; icon: 'sun' | 'bookOpen' | 'moon' }> = [
  { id: 'light', name: '晓白', key: 'header.themeLight', seed: '#5B52D6', icon: 'sun' },
  { id: 'paper', name: '护眼', key: 'header.themePaper', seed: '#7E6338', icon: 'bookOpen' },
  { id: 'dark', name: '夜读', key: 'header.themeDark', seed: '#5B52D6', icon: 'moon' },
]

const APP_NAVIGATION = [
  { id: 'library', icon: 'search', labelKey: 'header.findBooks', fallback: '找书' },
  { id: 'shelf', icon: 'library', labelKey: 'header.shelf', fallback: '书架' },
  { id: 'rss', icon: 'rss', labelKey: 'header.rss', fallback: '订阅' },
  { id: 'explore', icon: 'compass', labelKey: 'header.explore', fallback: '发现' },
  { id: 'settings', icon: 'settings', labelKey: 'header.settings', fallback: '设置' },
] as const

export function AppHeader({
  page,
  settings,
  searching,
  shelfTaskCount = 0,
  settingsTaskCount = 0,
  onSettingsTaskCountChange,
  onSettingsChange,
  onNavigate,
  onOpenConfigImport,
  onLogout,
  children,
}: AppHeaderProps) {
  const { t } = useTranslation()
  const devicesAutoStatus = useKindleAutoStatus(true)
  const [railExpanded, setRailExpanded] = useState<boolean>(readRailExpanded)
  const [themeDialogOpen, setThemeDialogOpen] = useState(false)
  const overflowMenuId = useId()
  const overflowMenuRef = useRef<HTMLElement | null>(null)

  const handleRailExpandedChange = (next: boolean) => {
    setRailExpanded(next)
    try {
      window.localStorage.setItem(NAV_RAIL_EXPANDED_KEY, next ? '1' : '0')
    } catch {
      // ignore storage quota/privacy mode failures
    }
  }

  useEffect(() => {
    const publishActive =
      devicesAutoStatus && ['waiting', 'publishing', 'failed'].includes(devicesAutoStatus.state) ? 1 : 0
    onSettingsTaskCountChange?.(publishActive)
  }, [devicesAutoStatus, onSettingsTaskCountChange])

  const handleLogout = async () => {
    const confirmed = await confirmDialog({
      title: t('header.logout', '退出登录'),
      message: t('header.logoutConfirm'),
      confirmLabel: t('header.logout', '退出登录'),
      tone: 'danger',
    })
    if (confirmed) {
      onLogout()
    }
  }

  const handleThemeChange = (theme: ReaderSettings['theme']) => {
    onSettingsChange({ ...settings, theme })
  }

  const toggleLightDark = () => {
    handleThemeChange(settings.theme === 'dark' ? 'light' : 'dark')
  }

  const closeOverflowMenu = () => {
    const host = overflowMenuRef.current as (HTMLElement & { hide?: (animate?: boolean) => void }) | null
    host?.hide?.(false)
  }

  const currentNav = APP_NAVIGATION.find(item => item.id === page) ?? APP_NAVIGATION[0]
  const currentThemeMeta = APP_THEMES.find(item => item.id === settings.theme) ?? APP_THEMES[0]
  const schemeIcon = settings.theme === 'dark' ? 'dark_mode' : 'light_mode'
  const schemeLabel = settings.theme === 'dark' ? '夜读深色' : '浅色模式'
  const railToggleLabel = railExpanded ? t('header.collapseNav') : t('header.expandNav')
  const brand = t('login.brand')
  const importLabel = t('header.webdav', '备份导入')

  const countFor = (id: (typeof APP_NAVIGATION)[number]['id']): number | null => {
    if (id === 'shelf' && shelfTaskCount > 0) return shelfTaskCount
    if (id === 'settings' && settingsTaskCount > 0) return settingsTaskCount
    return null
  }

  return (
    <div className="m3-app-shell lgw-shell">
      {/* Desktop Navigation Rail — BotGateway layout */}
      <aside
        className={`m3-desktop-rail lgw-rail-column${railExpanded ? ' expanded' : ''}`}
        data-expanded={railExpanded ? 'true' : 'false'}
        aria-label={t('header.mainNav')}
      >
        <div className="lgw-rail-top">
          <div className="lgw-rail-brand">
            <M3eIconButton
              toggle
              selected={railExpanded}
              aria-label={railToggleLabel}
              title={railToggleLabel}
              aria-expanded={railExpanded}
              aria-controls="legado-desktop-nav"
              onClick={() => handleRailExpandedChange(!railExpanded)}
            >
              <M3eIcon variant="rounded" name="menu" />
              <M3eIcon slot="selected" variant="rounded" name="menu_open" />
            </M3eIconButton>
            {railExpanded ? (
              <>
                <BookBrandMark size={34} />
                <div className="lgw-rail-brand-text">
                  <strong>{brand}</strong>
                </div>
              </>
            ) : null}
          </div>

          <div className="lgw-rail-fab-wrap">
            {railExpanded ? (
              <M3eButton variant="filled" size="small" className="lgw-rail-create-btn">
                <M3eIcon slot="icon" variant="rounded" name="add" />
                快速操作
                <M3eMenuTrigger htmlFor={overflowMenuId} />
                <M3eIcon slot="trailing-icon" variant="rounded" name="keyboard_arrow_down" />
              </M3eButton>
            ) : (
              <>
                <M3eFab
                  id="legado-compact-fab"
                  variant="primary"
                  size="small"
                  aria-label="快速操作"
                >
                  <M3eMenuTrigger htmlFor={overflowMenuId}>
                    <M3eIcon variant="rounded" name="add" />
                  </M3eMenuTrigger>
                </M3eFab>
                <M3eTooltip htmlFor="legado-compact-fab" position="after">
                  快速操作
                </M3eTooltip>
              </>
            )}
            <M3eMenu
              id={overflowMenuId}
              ref={overflowMenuRef as never}
              positionX={railExpanded ? 'after' : 'after'}
              positionY={railExpanded ? 'below' : 'below'}
            >
              <M3eMenuItem
                onClick={() => {
                  closeOverflowMenu()
                  onOpenConfigImport()
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="file_open" />
                {importLabel}
              </M3eMenuItem>
              <M3eMenuItem
                onClick={() => {
                  closeOverflowMenu()
                  onNavigate('library')
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="search" />
                网络找书
              </M3eMenuItem>
              <M3eMenuItem
                onClick={() => {
                  closeOverflowMenu()
                  onNavigate('shelf')
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="library_books" />
                书架管理
              </M3eMenuItem>
              <M3eMenuGap />
              <M3eMenuItem
                onClick={() => {
                  closeOverflowMenu()
                  setThemeDialogOpen(true)
                }}
              >
                <M3eIcon slot="icon" variant="rounded" name="tune" />
                外观与主题
              </M3eMenuItem>
            </M3eMenu>
          </div>

          <M3eNavRail className="lgw-nav-rail m3-nav-rail" mode={railExpanded ? 'expanded' : 'compact'}>
            {APP_NAVIGATION.map(item => {
              const isSelected = page === item.id
              const label = t(item.labelKey, item.fallback)
              const count = countFor(item.id)
              const badgeText =
                item.id === 'library' && searching
                  ? `${label} …`
                  : railExpanded && count !== null
                    ? `${label} (${count})`
                    : label
              return (
                <M3eNavItem
                  key={item.id}
                  id={`legado-rail-nav-${item.id}`}
                  selected={isSelected}
                  href={pathForPage(item.id)}
                  onClick={event => {
                    const me = event as unknown as MouseEvent
                    // Let native anchor activation handle modifier clicks (Ctrl/Cmd/Shift/Alt) and non-primary buttons.
                    if (me.metaKey || me.ctrlKey || me.shiftKey || me.altKey || me.button !== 0) {
                      return
                    }
                    event.preventDefault()
                    if (page !== item.id) onNavigate(item.id)
                  }}
                >
                  <M3eIcon
                    slot="icon"
                    variant="rounded"
                    name={iconSymbols[item.icon]}
                    filled={isSelected}
                  />
                  {badgeText}
                </M3eNavItem>
              )
            })}
          </M3eNavRail>
        </div>

        <div className="lgw-rail-footer m3-rail-footer">
          <M3eIconButton
            id="legado-rail-theme-btn"
            variant="tonal"
            aria-label="外观与主题"
            onClick={() => setThemeDialogOpen(true)}
          >
            <M3eThemeIcon
              color={currentThemeMeta.seed}
              scheme={settings.theme === 'dark' ? 'dark' : 'light'}
              variant="tonal-spot"
            />
          </M3eIconButton>
          <M3eTooltip htmlFor="legado-rail-theme-btn" position="after">
            外观与主题
          </M3eTooltip>
          <M3eIconButton id="legado-rail-scheme-btn" aria-label={`切换明暗模式（当前：${schemeLabel}）`} onClick={toggleLightDark}>
            <M3eIcon variant="rounded" name={schemeIcon} />
          </M3eIconButton>
          <M3eTooltip htmlFor="legado-rail-scheme-btn" position="after">
            {schemeLabel}（点击切换）
          </M3eTooltip>
          <M3eIconButton id="legado-rail-logout-btn" aria-label={t('header.logout', '退出登录')} onClick={() => void handleLogout()}>
            <M3eIcon variant="rounded" name="logout" />
          </M3eIconButton>
          <M3eTooltip htmlFor="legado-rail-logout-btn" position="after">
            {t('header.logout', '退出登录')}
          </M3eTooltip>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="m3-main-viewport lgw-main-column">
        <div className="m3-workspace-surface lgw-workspace-pane">
          <header className="m3-workspace-header lgw-top-bar">
            <div className="m3-workspace-title lgw-top-bar-left">
              <div className="lgw-mobile-brand m3-workspace-brand">
                <BookBrandMark size={36} />
              </div>
              <div className="lgw-top-bar-titles">
                <M3eHeading variant="headline" size="small" level={1} emphasized>
                  {t(currentNav.labelKey, currentNav.fallback)}
                </M3eHeading>
              </div>
            </div>

            <div className="m3-workspace-menu lgw-top-bar-actions">
              <M3eIconButton aria-label={t('header.openMenu')}>
                <M3eIcon variant="rounded" name="more_vert" />
                <M3eMenuTrigger htmlFor={`${overflowMenuId}-mobile`} />
              </M3eIconButton>
              <M3eMenu id={`${overflowMenuId}-mobile`} positionX="before" positionY="below">
                <M3eMenuItem
                  onClick={() => {
                    onOpenConfigImport()
                  }}
                >
                  <M3eIcon slot="icon" variant="rounded" name="file_open" />
                  {importLabel}
                </M3eMenuItem>
                <M3eMenuItem onClick={() => setThemeDialogOpen(true)}>
                  <M3eIcon slot="icon" variant="rounded" name="tune" />
                  外观与主题
                </M3eMenuItem>
                <M3eMenuItem onClick={toggleLightDark}>
                  <M3eIcon slot="icon" variant="rounded" name={schemeIcon} />
                  {schemeLabel}
                </M3eMenuItem>
                <M3eMenuItem
                  className="m3-menu-item-danger"
                  onClick={() => {
                    void handleLogout()
                  }}
                >
                  <M3eIcon slot="icon" variant="rounded" name="logout" />
                  {t('header.logout', '退出登录')}
                </M3eMenuItem>
              </M3eMenu>
            </div>
          </header>

          <main className="m3-workspace-content lgw-content-scroll">{children}</main>

          <footer className="lgw-footer-bar">
            <span className="lgw-footer-left">
              <span>Legado Server · 阅读工作台</span>
              <span className={`lgw-sync-indicator ${searching || shelfTaskCount > 0 ? 'reconnecting' : 'live'}`}>
                <span className="lgw-sync-dot" aria-hidden="true" />
                {searching ? '正在搜索书源…' : shelfTaskCount > 0 ? `${shelfTaskCount} 个书架任务进行中` : '服务已连接'}
              </span>
            </span>
            <span>{t(currentThemeMeta.key, currentThemeMeta.name)} · {schemeLabel}</span>
          </footer>
        </div>
      </div>

      {/* Mobile Bottom Navigation and quick-action FAB */}
      <nav className="m3-mobile-bottom-bar lgw-mobile-nav-wrap" aria-label={t('header.mainNav')}>
        <div className="lgw-mobile-fab-wrap">
          <M3eFab variant="primary" size="small" aria-label="快速操作">
            <M3eFabMenuTrigger htmlFor={`${overflowMenuId}-fab`}>
              <M3eIcon variant="rounded" name="add" />
            </M3eFabMenuTrigger>
          </M3eFab>
          <M3eFabMenu id={`${overflowMenuId}-fab`} variant="primary">
            <M3eFabMenuItem onClick={onOpenConfigImport}>
              <M3eIcon slot="icon" variant="rounded" name="file_open" filled />
              {importLabel}
            </M3eFabMenuItem>
            <M3eFabMenuItem onClick={() => onNavigate('library')}>
              <M3eIcon slot="icon" variant="rounded" name="search" filled />
              网络找书
            </M3eFabMenuItem>
            <M3eFabMenuItem onClick={() => setThemeDialogOpen(true)}>
              <M3eIcon slot="icon" variant="rounded" name="tune" filled />
              外观与主题
            </M3eFabMenuItem>
          </M3eFabMenu>
        </div>
        <M3eNavBar mode="compact" className="m3-mobile-nav-bar lgw-mobile-nav-bar">
          {APP_NAVIGATION.map(item => {
            const isSelected = page === item.id
            return (
              <M3eNavItem
                key={item.id}
                selected={isSelected}
                onClick={() => {
                  if (page !== item.id) onNavigate(item.id)
                }}
              >
                <M3eIcon variant="rounded" name={iconSymbols[item.icon]} slot="icon" filled={isSelected} />
                {t(item.labelKey, item.fallback)}
              </M3eNavItem>
            )
          })}
        </M3eNavBar>
      </nav>

      {themeDialogOpen ? (
        <M3eDialog
          open
          dismissible
          closeLabel="关闭"
          className="lgw-dialog"
          onClosed={() => setThemeDialogOpen(false)}
        >
          <span slot="header">外观与主题</span>
          <div className="lgw-dialog-body">
            <div className="lgw-seed-grid" style={{ gridTemplateColumns: '1fr' }}>
              {APP_THEMES.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`lgw-seed-btn${settings.theme === item.id ? ' active' : ''}`}
                  onClick={() => handleThemeChange(item.id)}
                >
                  <M3eThemeIcon color={item.seed} scheme={item.id === 'dark' ? 'dark' : 'light'} variant="tonal-spot" />
                  <span>{t(item.key, item.name)}</span>
                  {settings.theme === item.id ? <M3eIcon variant="rounded" name="check" /> : null}
                </button>
              ))}
            </div>
          </div>
          <M3eButton slot="actions" variant="text" onClick={() => setThemeDialogOpen(false)}>
            关闭
          </M3eButton>
        </M3eDialog>
      ) : null}
    </div>
  )
}
