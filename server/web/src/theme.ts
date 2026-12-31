import {
  argbFromHex,
  DynamicScheme,
  hexFromArgb,
  Hct,
  MaterialDynamicColors,
} from '@material/material-color-utilities'
import type { ReaderTheme } from './readerSettings'

const THEME_SEEDS: Record<ReaderTheme, string> = {
  light: '#5B52D6',
  dark: '#5B52D6',
  // Warm editorial seed for the paper (护眼) theme.
  paper: '#7E6338',
}

const STATUS_SEEDS = {
  success: '#1B8A4B',
  warning: '#B26A00',
  info: '#1769AA',
} as const

type MinimalStyleTarget = {
  style: {
    setProperty: (name: string, value: string) => void
  }
}

function buildScheme(seedHex: string, isDark: boolean): DynamicScheme {
  return new DynamicScheme({
    sourceColorHct: Hct.fromInt(argbFromHex(seedHex)),
    // Variant 2 = tonal-spot (matches <m3e-theme variant="tonal-spot">).
    variant: 2,
    contrastLevel: 0,
    isDark,
    specVersion: '2025',
  })
}

function collectSchemeTokens(scheme: DynamicScheme): Record<string, string> {
  const tokens: Record<string, string> = {}
  const colors = new MaterialDynamicColors()
  const allColors = [
    ...colors.allColors,
    colors.surfaceVariant(),
    colors.shadow(),
    colors.scrim(),
    colors.surfaceTint(),
  ]
  for (const color of allColors) {
    const token = `--md-sys-color-${color.name.replace(/_/g, '-').toLowerCase()}`
    tokens[token] = hexFromArgb(color.getArgb(scheme))
  }
  return tokens
}

function applyStatusAndMediaTokens(tokens: Record<string, string>, isDark: boolean): void {
  for (const role of ['success', 'warning', 'info'] as const) {
    const statusTokens = collectSchemeTokens(buildScheme(STATUS_SEEDS[role], isDark))
    const pairs: Array<[string, string]> = [
      [`--md-sys-color-${role}`, '--md-sys-color-primary'],
      [`--md-sys-color-on-${role}`, '--md-sys-color-on-primary'],
      [`--md-sys-color-${role}-container`, '--md-sys-color-primary-container'],
      [`--md-sys-color-on-${role}-container`, '--md-sys-color-on-primary-container'],
    ]
    for (const [target, source] of pairs) {
      const value = statusTokens[source]
      if (value) tokens[target] = value
    }
  }
  // Semantic media roles map to MD3 tertiary/secondary pairs.
  const mediaPairs: Array<[string, string]> = [
    ['--md-sys-color-comic', '--md-sys-color-tertiary'],
    ['--md-sys-color-on-comic', '--md-sys-color-on-tertiary'],
    ['--md-sys-color-comic-container', '--md-sys-color-tertiary-container'],
    ['--md-sys-color-on-comic-container', '--md-sys-color-on-tertiary-container'],
    ['--md-sys-color-audio', '--md-sys-color-secondary'],
    ['--md-sys-color-on-audio', '--md-sys-color-on-secondary'],
    ['--md-sys-color-audio-container', '--md-sys-color-secondary-container'],
    ['--md-sys-color-on-audio-container', '--md-sys-color-on-secondary-container'],
  ]
  for (const [target, source] of mediaPairs) {
    const value = tokens[source]
    if (value) tokens[target] = value
  }
}

/**
 * Compute MD3 Expressive (`--md-sys-color-*`) tokens for a theme in memory.
 * Shared by applyThemeClasses, scoped dark surfaces (comic reader), and the
 * pre-hydration bootstrap script so first paint already has exact colors.
 */
export function computeThemeTokens(theme: ReaderTheme): Record<string, string> {
  const isDark = theme === 'dark'
  const tokens = collectSchemeTokens(buildScheme(THEME_SEEDS[theme], isDark))
  applyStatusAndMediaTokens(tokens, isDark)
  return tokens
}

export type ThemeBootstrapEntry = {
  color: string
  scheme: 'light' | 'dark'
  mode: 'light' | 'dark'
  meta: string
  tokens: Record<string, string>
}

export function getThemeBootstrapMap(): Record<ReaderTheme, ThemeBootstrapEntry> {
  const list: ReaderTheme[] = ['light', 'paper', 'dark']
  const entries = list.map(theme => {
    const mode = (theme === 'dark' ? 'dark' : 'light') as 'light' | 'dark'
    const tokens = computeThemeTokens(theme)
    return [theme, {
      color: THEME_SEEDS[theme],
      scheme: mode,
      mode,
      meta: tokens['--md-sys-color-surface'],
      tokens,
    }] as const
  })
  return Object.fromEntries(entries) as Record<ReaderTheme, ThemeBootstrapEntry>
}

let lastAppliedTheme: ReaderTheme | '' = ''

export function applyThemeClasses(theme: ReaderTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const classes = ['theme-light', 'theme-paper', 'theme-dark']
  root.classList.remove(...classes)
  root.classList.add(`theme-${theme}`)
  document.body.classList.remove(...classes)
  document.body.classList.add(`theme-${theme}`)

  const mode = theme === 'dark' ? 'dark' : 'light'
  root.setAttribute('data-theme-mode', mode)
  root.setAttribute('data-theme', theme === 'paper' ? 'paper' : 'legado')
  root.style.colorScheme = mode

  if (theme !== lastAppliedTheme) {
    const tokens = computeThemeTokens(theme)
    const style = (root as unknown as MinimalStyleTarget).style
    for (const [name, value] of Object.entries(tokens)) {
      style.setProperty(name, value)
    }
    lastAppliedTheme = theme
  }

  // Keep the app-level <m3e-theme> in sync so spring tokens and internal state agree.
  const m3eTheme = document.querySelector('m3e-theme')
  if (m3eTheme) {
    m3eTheme.setAttribute('variant', 'tonal-spot')
    m3eTheme.setAttribute('motion', 'expressive')
    m3eTheme.setAttribute('scheme', mode)
    m3eTheme.setAttribute('color', THEME_SEEDS[theme])
  }

  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) {
    const surface = computeThemeTokens(theme)['--md-sys-color-surface']
    if (surface) meta.setAttribute('content', surface)
  }
}
