import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { M3eAppBar } from '@m3e/react/app-bar'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eMenu, M3eMenuGap, M3eMenuItem, type M3eMenuElement } from '@m3e/react/menu'
import { M3eNavBar, M3eNavItem } from '@m3e/react/nav-bar'
import { M3eNavMenu, M3eNavMenuItem } from '@m3e/react/nav-menu'
import { M3eNavRail } from '@m3e/react/nav-rail'
import { useTranslation } from 'react-i18next'
import { pathForPage, type AppPage } from './appRoutes'
import { confirmDialog } from './ConfirmDialog'
import { Icon } from './icons'
import { useKindleAutoStatus } from './kindleRealtimeStore'
import { Logo } from './Logo'
import type { ReaderSettings } from './readerSettings'

const NAV_RAIL_EXPANDED_KEY = 'legado_nav_rail_expanded'

function readRailExpanded(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(NAV_RAIL_EXPANDED_KEY) === '1'
  } catch {
    return false
  }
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

export const APP_THEMES: ReadonlyArray<{ id: ReaderSettings['theme']; name: string; key: string; icon: 'sun' | 'bookOpen' | 'moon' }> = [
  { id: 'light', name: '晓白', key: 'header.themeLight', icon: 'sun' },
  { id: 'paper', name: '护眼', key: 'header.themePaper', icon: 'bookOpen' },
  { id: 'dark', name: '夜读', key: 'header.themeDark', icon: 'moon' },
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
  const [overflowOpen, setOverflowOpen] = useState(false)
  const overflowMenuRef = useRef<M3eMenuElement | null>(null)
  const overflowAnchorRef = useRef<HTMLSpanElement | null>(null)

  const handleRailExpandedChange = (next: boolean) => {
    setRailExpanded(next)
    try {
      window.localStorage.setItem(NAV_RAIL_EXPANDED_KEY, next ? '1' : '0')
    } catch {
      // ignore storage quota/privacy mode failures
    }
  }

  useEffect(() => {
    const publishActive = devicesAutoStatus &&
      ['waiting', 'publishing', 'failed'].includes(devicesAutoStatus.state)
      ? 1
      : 0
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

  const cycleTheme = () => {
    const idx = APP_THEMES.findIndex(item => item.id === settings.theme)
    const next = APP_THEMES[(idx + 1) % APP_THEMES.length]
    handleThemeChange(next.id)
  }

  const toggleOverflowMenu = () => {
    const menu = overflowMenuRef.current
    const anchor = overflowAnchorRef.current
    if (menu && anchor) void menu.toggle(anchor)
  }

  const closeOverflowMenu = () => {
    overflowMenuRef.current?.hide(false)
    setOverflowOpen(false)
  }

  // In an initially expanded M3E rail, the label's collapsible can stay at zero width.
  const DesktopNav = railExpanded ? M3eNavMenu : M3eNavRail
  const DesktopNavItem = railExpanded ? M3eNavMenuItem : M3eNavItem

  const currentNav = APP_NAVIGATION.find(item => item.id === page) ?? APP_NAVIGATION[0]
  const currentThemeMeta = APP_THEMES.find(item => item.id === settings.theme) ?? APP_THEMES[0]

  const resolveBadge = (id: (typeof APP_NAVIGATION)[number]['id']): string | undefined => {
    if (id === 'library' && searching) return ''
    if (id === 'shelf' && shelfTaskCount > 0) return shelfTaskCount > 99 ? '99+' : String(shelfTaskCount)
    if (id === 'settings' && settingsTaskCount > 0) return settingsTaskCount > 99 ? '99+' : String(settingsTaskCount)
    return undefined
  }

  return (
    <div className="m3-app-shell">
      {/* Material 3 Expressive Navigation Rail (Desktop >= 840px) */}
      <aside
        className="m3-desktop-rail"
        data-expanded={railExpanded ? 'true' : 'false'}
        aria-label={t('header.mainNav')}
      >
        <div className="m3-rail-header">
          {railExpanded ? (
            <>
              <button
                type="button"
                className="m3-rail-brand-btn"
                title={t('login.brand')}
                aria-label={t('login.brand')}
                onClick={() => onNavigate('library')}
              >
                <Logo size={24} />
                <span className="m3-title-md m3-truncate">{t('login.brand', '阅读')}</span>
              </button>
              <M3eIconButton
                variant="standard"
                size="small"
                title={t('header.collapseNav', '收起导航')}
                aria-label={t('header.collapseNav', '收起导航')}
                onClick={() => handleRailExpandedChange(false)}
              >
                <Icon name="panelLeft" size={20} />
              </M3eIconButton>
            </>
          ) : (
            <M3eIconButton
              variant="standard"
              title={`${t('login.brand')} · ${t('header.expandNav', '展开导航')}`}
              aria-label={`${t('login.brand')} · ${t('header.expandNav', '展开导航')}`}
              onClick={() => handleRailExpandedChange(true)}
            >
              <Logo size={26} />
            </M3eIconButton>
          )}
        </div>

        <DesktopNav className="m3-nav-rail" aria-label={t('header.mainNav')}>
          {APP_NAVIGATION.map(item => {
            const badge = resolveBadge(item.id)
            const label = t(item.labelKey, item.fallback)
            return (
              <DesktopNavItem
                key={item.id}
                selected={page === item.id}
                aria-label={badge ? `${label} ${badge}` : label}
                href={railExpanded ? pathForPage(item.id) : undefined}
                onClickCapture={(event: ReactMouseEvent) => {
                  if (
                    railExpanded &&
                    (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                  ) {
                    // Stop the menu's selection handler and preserve the anchor's default action.
                    event.stopPropagation()
                  }
                }}
                onClick={event => {
                  if (railExpanded) event.preventDefault()
                  if (page !== item.id) onNavigate(item.id)
                }}
              >
                <Icon slot="icon" name={item.icon} size={22} />
                <span slot={railExpanded ? 'label' : undefined} className="m3-nav-item-label">
                  <span className="m3-nav-item-text">{label}</span>
                  {badge !== undefined &&
                    (badge === '' ? (
                      <span className="m3-nav-dot-indicator" aria-hidden="true" />
                    ) : (
                      <span className="m3-count-badge">{badge}</span>
                    ))}
                </span>
              </DesktopNavItem>
            )
          })}
        </DesktopNav>

        <div className="m3-rail-footer">
          {railExpanded ? (
            <>
              <button
                type="button"
                className="m3-rail-footer-btn"
                title={`切换主题（当前：${t(currentThemeMeta.key, currentThemeMeta.name)}）`}
                onClick={cycleTheme}
              >
                <Icon name={currentThemeMeta.icon} size={24} />
                <span className="m3-truncate">{t(currentThemeMeta.key, currentThemeMeta.name)}</span>
              </button>
              <button
                type="button"
                className="m3-rail-footer-btn"
                onClick={() => onOpenConfigImport()}
              >
                <Icon name="importFile" size={24} />
                <span className="m3-truncate">{t('header.webdav', '备份导入')}</span>
              </button>
              <button
                type="button"
                data-tone="danger"
                className="m3-rail-footer-btn"
                onClick={() => {
                  void handleLogout()
                }}
              >
                <Icon name="logOut" size={24} />
                <span className="m3-truncate">{t('header.logout', '退出登录')}</span>
              </button>
            </>
          ) : (
            <>
              <M3eIconButton
                variant="standard"
                size="small"
                title={`切换主题（当前：${t(currentThemeMeta.key, currentThemeMeta.name)}）`}
                aria-label={t(currentThemeMeta.key, currentThemeMeta.name)}
                onClick={cycleTheme}
              >
                <Icon name={currentThemeMeta.icon} size={20} />
              </M3eIconButton>
              <M3eIconButton
                variant="standard"
                size="small"
                title={t('header.webdav', '备份导入')}
                aria-label={t('header.webdav', '备份导入')}
                onClick={() => onOpenConfigImport()}
              >
                <Icon name="importFile" size={20} />
              </M3eIconButton>
              <M3eIconButton
                variant="standard"
                size="small"
                data-tone="danger"
                className="m3-icon-btn"
                title={t('header.logout', '退出登录')}
                aria-label={t('header.logout', '退出登录')}
                onClick={() => {
                  void handleLogout()
                }}
              >
                <Icon name="logOut" size={20} />
              </M3eIconButton>
            </>
          )}
        </div>
      </aside>

      {/* Material 3 Expressive App Bar (Mobile & Tablet < 840px) */}
      <header className="m3-mobile-top-bar">
        <M3eAppBar size="small" className="m3-mobile-app-bar">
          <span slot="leading" className="m3-app-bar-leading">
            <M3eIconButton
              variant="standard"
              size="small"
              aria-label={t('login.brand')}
              onClick={() => onNavigate('library')}
            >
              <Logo size={24} />
            </M3eIconButton>
          </span>
          <span slot="title" className="m3-mobile-app-title">
            {t(currentNav.labelKey, currentNav.fallback)}
          </span>
          <div slot="trailing" className="m3-app-bar-trailing">
            <M3eIconButton
              variant="standard"
              size="small"
              title={t(currentThemeMeta.key, currentThemeMeta.name)}
              aria-label={t(currentThemeMeta.key, currentThemeMeta.name)}
              onClick={cycleTheme}
            >
              <Icon name={currentThemeMeta.icon} size={20} />
            </M3eIconButton>
            <span ref={overflowAnchorRef} style={{ display: 'inline-flex' }}>
              <M3eIconButton
                variant="standard"
                size="small"
                aria-label={t('header.openMenu')}
                aria-haspopup="menu"
                aria-expanded={overflowOpen}
                onClick={toggleOverflowMenu}
              >
                <Icon name="more" size={20} />
              </M3eIconButton>
            </span>
            <M3eMenu
              ref={overflowMenuRef}
              positionX="before"
              positionY="below"
              onToggle={e => setOverflowOpen((e as ToggleEvent).newState === 'open')}
            >
              {APP_THEMES.map(item => (
                <M3eMenuItem
                  key={item.id}
                  onClick={() => {
                    handleThemeChange(item.id)
                    closeOverflowMenu()
                  }}
                >
                  <Icon slot="icon" name={item.icon} size={18} />
                  {t(item.key, item.name)}
                  {settings.theme === item.id ? ' ✓' : ''}
                </M3eMenuItem>
              ))}
              <M3eMenuGap />
              <M3eMenuItem
                onClick={() => {
                  closeOverflowMenu()
                  onOpenConfigImport()
                }}
              >
                <Icon slot="icon" name="importFile" size={18} />
                {t('header.webdav', '备份导入')}
              </M3eMenuItem>
              <M3eMenuItem
                className="m3-menu-item-danger"
                onClick={() => {
                  closeOverflowMenu()
                  void handleLogout()
                }}
              >
                <Icon slot="icon" name="logOut" size={18} />
                {t('header.logout', '退出登录')}
              </M3eMenuItem>
            </M3eMenu>
          </div>
        </M3eAppBar>
      </header>

      {/* Main Content Workspace */}
      <main className="m3-main-viewport">
        <div className="m3-workspace-surface">{children}</div>
      </main>

      {/* Material 3 Expressive Navigation Bar (Mobile & Tablet < 840px) */}
      <nav className="m3-mobile-bottom-bar" aria-label={t('header.mainNav')}>
        <M3eNavBar mode="compact" className="m3-mobile-nav-bar">
          {APP_NAVIGATION.map(item => {
            const badge = resolveBadge(item.id)
            return (
              <M3eNavItem
                key={item.id}
                selected={page === item.id}
                onClick={() => {
                  if (page !== item.id) onNavigate(item.id)
                }}
              >
                <Icon slot="icon" name={item.icon} size={22} />
                <span className="m3-nav-item-label">
                  <span className="m3-nav-item-text">{t(item.labelKey, item.fallback)}</span>
                  {badge !== undefined &&
                    (badge === '' ? (
                      <span className="m3-nav-dot-indicator" aria-hidden="true" />
                    ) : (
                      <span className="m3-count-badge">{badge}</span>
                    ))}
                </span>
              </M3eNavItem>
            )
          })}
        </M3eNavBar>
      </nav>
    </div>
  )
}
