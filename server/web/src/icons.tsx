import type { CSSProperties, MouseEventHandler } from 'react'
import { M3eIcon } from '@m3e/react/icon'
import '@m3e/icons/rounded/add'
import '@m3e/icons/rounded/arrow_back'
import '@m3e/icons/rounded/arrow_downward'
import '@m3e/icons/rounded/arrow_forward'
import '@m3e/icons/rounded/arrow_upward'
import '@m3e/icons/rounded/auto_stories'
import '@m3e/icons/rounded/bookmark'
import '@m3e/icons/rounded/bug_report'
import '@m3e/icons/rounded/check'
import '@m3e/icons/rounded/check_circle'
import '@m3e/icons/rounded/chevron_right'
import '@m3e/icons/rounded/close'
import '@m3e/icons/rounded/cloud_download'
import '@m3e/icons/rounded/code'
import '@m3e/icons/rounded/content_copy'
import '@m3e/icons/rounded/content_paste'
import '@m3e/icons/rounded/cookie'
import '@m3e/icons/rounded/dark_mode'
import '@m3e/icons/rounded/data_object'
import '@m3e/icons/rounded/delete'
import '@m3e/icons/rounded/description'
import '@m3e/icons/rounded/devices'
import '@m3e/icons/rounded/dns'
import '@m3e/icons/rounded/download'
import '@m3e/icons/rounded/edit'
import '@m3e/icons/rounded/explore'
import '@m3e/icons/rounded/file_open'
import '@m3e/icons/rounded/folder'
import '@m3e/icons/rounded/format_list_bulleted'
import '@m3e/icons/rounded/fullscreen'
import '@m3e/icons/rounded/grid_view'
import '@m3e/icons/rounded/history'
import '@m3e/icons/rounded/home'
import '@m3e/icons/rounded/image'
import '@m3e/icons/rounded/key'
import '@m3e/icons/rounded/keyboard_arrow_down'
import '@m3e/icons/rounded/language'
import '@m3e/icons/rounded/library_books'
import '@m3e/icons/rounded/light_mode'
import '@m3e/icons/rounded/logout'
import '@m3e/icons/rounded/menu'
import '@m3e/icons/rounded/menu_book'
import '@m3e/icons/rounded/menu_open'
import '@m3e/icons/rounded/monitor_heart'
import '@m3e/icons/rounded/more_horiz'
import '@m3e/icons/rounded/more_vert'
import '@m3e/icons/rounded/open_in_new'
import '@m3e/icons/rounded/pause'
import '@m3e/icons/rounded/pin_drop'
import '@m3e/icons/rounded/play_arrow'
import '@m3e/icons/rounded/refresh'
import '@m3e/icons/rounded/rss_feed'
import '@m3e/icons/rounded/save'
import '@m3e/icons/rounded/search'
import '@m3e/icons/rounded/send'
import '@m3e/icons/rounded/sensors'
import '@m3e/icons/rounded/settings'
import '@m3e/icons/rounded/star'
import '@m3e/icons/rounded/stop'
import '@m3e/icons/rounded/tune'
import '@m3e/icons/rounded/upload'
import '@m3e/icons/rounded/view_sidebar'
import '@m3e/icons/rounded/visibility'
import '@m3e/icons/rounded/visibility_off'
import '@m3e/icons/rounded/volume_up'
import '@m3e/icons/rounded/warning'
import '@m3e/icons/rounded/wifi'

export type IconName =
  | 'activity'
  | 'alert'
  | 'arrowDown'
  | 'arrowLeft'
  | 'arrowRight'
  | 'arrowUp'
  | 'book'
  | 'bookOpen'
  | 'bookmark'
  | 'braces'
  | 'bug'
  | 'check'
  | 'checkCircle'
  | 'chevronDown'
  | 'chevronRight'
  | 'close'
  | 'cloudDownload'
  | 'code'
  | 'compass'
  | 'cookie'
  | 'copy'
  | 'paste'
  | 'device'
  | 'download'
  | 'edit'
  | 'externalLink'
  | 'eye'
  | 'eyeOff'
  | 'file'
  | 'folder'
  | 'globe'
  | 'grid'
  | 'history'
  | 'home'
  | 'image'
  | 'importFile'
  | 'key'
  | 'library'
  | 'list'
  | 'logOut'
  | 'maximize'
  | 'menu'
  | 'menuOpen'
  | 'more'
  | 'moreVertical'
  | 'moon'
  | 'panelLeft'
  | 'pin'
  | 'plus'
  | 'refresh'
  | 'rss'
  | 'save'
  | 'search'
  | 'send'
  | 'server'
  | 'settings'
  | 'sliders'
  | 'source'
  | 'star'
  | 'sun'
  | 'trash'
  | 'upload'
  | 'volume2'
  | 'play'
  | 'pause'
  | 'stop'
  | 'wifi'

const ICON_SYMBOLS: Record<IconName, string> = {
  activity: 'monitor_heart',
  alert: 'warning',
  arrowDown: 'arrow_downward',
  arrowLeft: 'arrow_back',
  arrowRight: 'arrow_forward',
  arrowUp: 'arrow_upward',
  book: 'menu_book',
  bookOpen: 'auto_stories',
  bookmark: 'bookmark',
  braces: 'data_object',
  bug: 'bug_report',
  check: 'check',
  checkCircle: 'check_circle',
  chevronDown: 'keyboard_arrow_down',
  chevronRight: 'chevron_right',
  close: 'close',
  cloudDownload: 'cloud_download',
  code: 'code',
  compass: 'explore',
  cookie: 'cookie',
  copy: 'content_copy',
  paste: 'content_paste',
  device: 'devices',
  download: 'download',
  edit: 'edit',
  externalLink: 'open_in_new',
  eye: 'visibility',
  eyeOff: 'visibility_off',
  file: 'description',
  folder: 'folder',
  globe: 'language',
  grid: 'grid_view',
  history: 'history',
  home: 'home',
  image: 'image',
  importFile: 'file_open',
  key: 'key',
  library: 'library_books',
  list: 'format_list_bulleted',
  logOut: 'logout',
  maximize: 'fullscreen',
  menu: 'menu',
  menuOpen: 'menu_open',
  more: 'more_horiz',
  moreVertical: 'more_vert',
  moon: 'dark_mode',
  panelLeft: 'view_sidebar',
  pin: 'pin_drop',
  plus: 'add',
  refresh: 'refresh',
  rss: 'rss_feed',
  save: 'save',
  search: 'search',
  send: 'send',
  server: 'dns',
  settings: 'settings',
  sliders: 'tune',
  source: 'sensors',
  star: 'star',
  sun: 'light_mode',
  trash: 'delete',
  upload: 'upload',
  volume2: 'volume_up',
  play: 'play_arrow',
  pause: 'pause',
  stop: 'stop',
  wifi: 'wifi',
}

export function Icon({
  name,
  size = 16,
  className,
  style,
  title,
  onClick,
  slot,
  filled,
  'aria-label': ariaLabel,
}: {
  name: IconName
  size?: number | string
  className?: string
  style?: CSSProperties
  title?: string
  onClick?: MouseEventHandler<HTMLElement>
  slot?: string
  filled?: boolean
  'aria-label'?: string
}) {
  const pxSize = typeof size === 'number' ? `${size}px` : size
  return (
    <M3eIcon
      slot={slot}
      variant="rounded"
      name={ICON_SYMBOLS[name]}
      filled={filled}
      className={className}
      style={{ '--m3e-icon-size': pxSize, flexShrink: 0, ...style } as CSSProperties}
      title={title}
      onClick={onClick}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    />
  )
}
