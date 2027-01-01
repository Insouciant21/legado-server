import type { CSSProperties, ReactNode } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eHeading } from '@m3e/react/heading'
import { M3eIcon } from '@m3e/react/icon'
import { M3eMenu, M3eMenuItem, M3eMenuTrigger } from '@m3e/react/menu'
import { M3eShape, type ShapeName } from '@m3e/react/shape'
import { useId } from 'react'
import '../icons'

/** Build a DOM id safe for `document.querySelector('#' + id)` (ASCII letters/digits/hyphen). */
export function toDomId(prefix: string, raw: string): string {
  const encoded = Array.from(raw, ch => ch.codePointAt(0)!.toString(16)).join('-')
  return `${prefix}-${encoded || 'empty'}`.replace(/[^A-Za-z0-9_-]/g, '_')
}

/** MD3 Expressive emblem badge: M3eShape with an inner icon. */
export function ShapeIcon({
  icon,
  shape = '4-leaf-clover',
  tone = 'primary',
  size,
  filled,
  className = '',
}: {
  icon: string
  shape?: ShapeName
  tone?: 'primary' | 'secondary' | 'tertiary' | 'surface' | 'origin'
  size?: number
  filled?: boolean
  className?: string
}) {
  return (
    <M3eShape
      name={shape}
      className={`lgw-shape ${tone} ${className}`.trim()}
      style={size ? ({ '--m3e-shape-size': `${size}px` } as CSSProperties) : undefined}
      aria-hidden="true"
    >
      <span className="lgw-shape-inner">
        <M3eIcon variant="rounded" name={icon} filled={filled} />
      </span>
    </M3eShape>
  )
}

/** BotGateway emblem adapted with an open book glyph inside a 9-sided cookie shape. */
export function BookBrandMark({ size = 34 }: { size?: number }) {
  return (
    <span className="lgw-brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <M3eShape
        name="9-sided-cookie"
        className="lgw-brand-shape"
        style={{ '--m3e-shape-size': `${size}px` } as CSSProperties}
      >
        <svg viewBox="0 0 40 40" className="lgw-brand-glyph" fill="none" focusable="false">
          <path
            d="M10.5 12.2c3.6-1.2 6.9-.4 9.5 1.8 2.6-2.2 5.9-3 9.5-1.8v15.4c-3.6-1.2-6.9-.4-9.5 1.8-2.6-2.2-5.9-3-9.5-1.8V12.2Z"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinejoin="round"
          />
          <path d="M20 14v15.4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      </M3eShape>
    </span>
  )
}

export type StatusPillTone = 'on' | 'off' | 'warn' | 'error' | 'primary' | 'secondary' | 'tertiary'

export function StatusPill({ tone, children }: { tone: StatusPillTone; children: ReactNode }) {
  return (
    <span className={`lgw-status-pill ${tone}`}>
      <span className="lgw-dot" aria-hidden="true" />
      {children}
    </span>
  )
}

/** BotGateway dashed empty state with a 68px M3eShape emblem. */
export function LgwEmptyState({
  icon,
  shape = '4-leaf-clover',
  title,
  description,
  action,
}: {
  icon: string
  shape?: ShapeName
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="lgw-empty-state">
      <M3eShape className="lgw-empty-shape" name={shape} aria-hidden="true">
        <span className="lgw-shape-inner">
          <M3eIcon variant="rounded" name={icon} />
        </span>
      </M3eShape>
      <M3eHeading variant="title" size="large" emphasized>
        {title}
      </M3eHeading>
      {description ? <p>{description}</p> : null}
      {action ? <div className="lgw-empty-actions">{action}</div> : null}
    </div>
  )
}

export function LgwKpiCard({
  label,
  value,
  icon,
  shape = '4-leaf-clover',
  tone = 'primary',
  meta,
  selected,
  onClick,
}: {
  label: string
  value: ReactNode
  icon: string
  shape?: ShapeName
  tone?: 'primary' | 'secondary' | 'tertiary' | 'origin'
  meta?: ReactNode
  selected?: boolean
  onClick?: () => void
}) {
  const inner = (
    <>
      <div className="lgw-kpi-top">
        <span className="lgw-kpi-label">{label}</span>
        {onClick ? <M3eIcon className="lgw-kpi-cue" variant="rounded" name="chevron_right" /> : null}
      </div>
      <div className="lgw-kpi-main">
        <div className="lgw-kpi-value">{value}</div>
        <M3eShape className={`lgw-kpi-shape ${tone}`} name={shape} aria-hidden="true">
          <span className="lgw-shape-inner">
            <M3eIcon variant="rounded" name={icon} filled />
          </span>
        </M3eShape>
      </div>
      {meta ? <div className="lgw-kpi-meta">{meta}</div> : null}
    </>
  )

  if (!onClick) {
    return <div className={`lgw-kpi-card static${selected ? ' selected' : ''}`}>{inner}</div>
  }

  return (
    <button
      type="button"
      className={`lgw-kpi-card${selected ? ' selected' : ''}`}
      aria-pressed={Boolean(selected)}
      onClick={onClick}
    >
      {inner}
    </button>
  )
}

export interface GroupFilterOption {
  value: string
  label: string
  count?: number
}

/**
 * BotGateway toolbar group filter: compact tonal button + M3eMenu (never a form-field dropdown).
 */
export function GroupMenuButton({
  options,
  totalCount,
  selected,
  onSelect,
  allLabel = '全部分组',
}: {
  options: GroupFilterOption[]
  totalCount: number
  selected: string
  onSelect: (value: string) => void
  allLabel?: string
}) {
  const rawId = useId()
  const menuId = `lgw-grp-menu${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`
  if (options.length === 0) return null

  const activeOpt = options.find(o => o.value === selected)
  const label = activeOpt ? activeOpt.label : `${allLabel} (${totalCount})`

  return (
    <div className="lgw-group-menu-wrap">
      <M3eButton variant={activeOpt ? 'filled' : 'tonal'} type="button" className="lgw-group-menu-btn">
        <M3eIcon slot="icon" variant="rounded" name="public" />
        {label}
        <M3eMenuTrigger htmlFor={menuId} />
        <M3eIcon slot="trailing-icon" variant="rounded" name="keyboard_arrow_down" />
      </M3eButton>
      <M3eMenu id={menuId} positionX="after" positionY="below" aria-label={allLabel} className="lgw-group-menu">
        <M3eMenuItem onClick={() => onSelect('')}>
          {!activeOpt ? <M3eIcon slot="icon" variant="rounded" name="check" /> : null}
          {`${allLabel} (${totalCount})`}
        </M3eMenuItem>
        {options.map(opt => {
          const active = selected === opt.value
          return (
            <M3eMenuItem key={opt.value} onClick={() => onSelect(active ? '' : opt.value)}>
              {active ? <M3eIcon slot="icon" variant="rounded" name="check" /> : null}
              {opt.count !== undefined ? `${opt.label} (${opt.count})` : opt.label}
            </M3eMenuItem>
          )
        })}
      </M3eMenu>
    </div>
  )
}

export interface MenuFilterOption<T extends string = string> {
  value: T
  label: string
}

/** BotGateway-style toolbar menu filter button (replaces form-field dropdowns in toolbars). */
export function MenuFilterButton<T extends string = string>({
  label,
  value,
  options,
  onSelect,
  allLabel,
  icon,
  prefixLabel,
}: {
  label: string
  value: T
  options: MenuFilterOption<T>[]
  onSelect: (value: T) => void
  allLabel?: string
  icon?: string
  prefixLabel?: string
}) {
  const rawId = useId()
  const menuId = `lgw-flt-menu${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`
  const active = options.find(o => o.value === value)
  const showLabel = prefixLabel ?? label
  const text = active ? `${showLabel}：${active.label}` : label

  return (
    <div className="lgw-group-menu-wrap">
      <M3eButton variant="tonal" type="button" className="lgw-group-menu-btn" aria-label={label}>
        {icon ? <M3eIcon slot="icon" variant="rounded" name={icon} /> : null}
        {text}
        <M3eMenuTrigger htmlFor={menuId} />
        <M3eIcon slot="trailing-icon" variant="rounded" name="keyboard_arrow_down" />
      </M3eButton>
      <M3eMenu id={menuId} positionX="after" positionY="below" aria-label={label}>
        {allLabel !== undefined ? (
          <M3eMenuItem onClick={() => onSelect('' as T)}>
            {value === '' ? <M3eIcon slot="icon" variant="rounded" name="check" /> : null}
            {allLabel}
          </M3eMenuItem>
        ) : null}
        {options.map(opt => {
          const isActive = opt.value === value
          return (
            <M3eMenuItem key={opt.value} onClick={() => onSelect(opt.value)}>
              {isActive ? <M3eIcon slot="icon" variant="rounded" name="check" /> : null}
              {opt.label}
            </M3eMenuItem>
          )
        })}
      </M3eMenu>
    </div>
  )
}
