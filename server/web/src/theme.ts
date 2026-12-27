import { applyScheme, createScheme, tonalSpot } from 'material/theme/2025'
import type { ReaderTheme } from './readerSettings'

const THEME_SEEDS: Record<ReaderTheme, string> = {
  light: '#6750a4',
  dark: '#6750a4',
  // Warm editorial olive-bronze seed so material/theme/2025 natively generates
  // warm parchment surfaces (#FFF8F3 -> #EFE0CE), sepia ink (#3A3125), and
  // ochre-bronze accents without any hardcoded surface overrides.
  paper: '#7E6338',
}

const HARMONIZED_STATUS_ROLES = ['success', 'warning', 'info'] as const
const THEME_SPEC = '2025' as const

type MinimalStyleTarget = {
  style: {
    setProperty: (name: string, value: string) => void
  }
}

function deriveStatusContainerPair(
  harmonizedStatusHex: string,
  mode: 'light' | 'dark',
): { container: string; onContainer: string } | null {
  if (!harmonizedStatusHex) return null
  const tokens: Record<string, string> = {}
  const collector: MinimalStyleTarget = {
    style: {
      setProperty: (name, value) => {
        tokens[name] = value
      },
    },
  }
  const statusScheme = createScheme(harmonizedStatusHex, {
    variant: tonalSpot,
    mode,
    contrast: 0,
    spec: THEME_SPEC,
  })
  applyScheme(statusScheme, collector as unknown as HTMLElement)
  const container = tokens['--mtrl-sys-color-primary-container']
  const onContainer = tokens['--mtrl-sys-color-on-primary-container']
  return container && onContainer ? { container, onContainer } : null
}

/**
 * Compute every --mtrl-sys-color-* token this app consumes, purely in memory.
 * Shared by applyThemeClasses, scoped dark surfaces (comic reader), and the
 * pre-hydration bootstrap script so first paint already has the right colors.
 * Never read scheme.*-fixed or scheme.*Dim getters: under spec 2025 in
 * material@3.20.2 they either recurse infinitely or are undefined.
 */
export function computeThemeTokens(theme: ReaderTheme): Record<string, string> {
  const mode = theme === 'dark' ? 'dark' : 'light'
  const scheme = createScheme(THEME_SEEDS[theme], {
    variant: tonalSpot,
    mode,
    contrast: 0,
    spec: THEME_SPEC,
  })
  const tokens: Record<string, string> = {}
  const collector: MinimalStyleTarget = {
    style: {
      setProperty: (name, value) => {
        tokens[name] = value
      },
    },
  }
  applyScheme(scheme, collector as unknown as HTMLElement)

  for (const role of HARMONIZED_STATUS_ROLES) {
    const pair = deriveStatusContainerPair(tokens[`--mtrl-sys-color-${role}`], mode)
    if (pair) {
      tokens[`--mtrl-sys-color-${role}-container`] = pair.container
      tokens[`--mtrl-sys-color-on-${role}-container`] = pair.onContainer
    }
  }

  tokens['--mtrl-sys-color-background'] = tokens['--mtrl-sys-color-surface']
  tokens['--mtrl-sys-color-on-background'] = tokens['--mtrl-sys-color-on-surface']
  return tokens
}

export type ThemeBootstrapEntry = {
  mode: 'light' | 'dark'
  meta: string
  tokens: Record<string, string>
}

export function getThemeBootstrapMap(): Record<ReaderTheme, ThemeBootstrapEntry> {
  const themes: ReaderTheme[] = ['light', 'paper', 'dark']
  const entries = themes.map(theme => {
    const tokens = computeThemeTokens(theme)
    return [theme, {
      mode: (theme === 'dark' ? 'dark' : 'light') as 'light' | 'dark',
      meta: tokens['--mtrl-sys-color-surface'],
      tokens,
    }] as const
  })
  return Object.fromEntries(entries) as Record<ReaderTheme, ThemeBootstrapEntry>
}

let lastAppliedKey = ''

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

  const key = `${theme}:${mode}`
  if (key !== lastAppliedKey) {
    // MD3 Expressive 2025 (tonalSpot): primary/secondary/tertiary roles and
    // harmonized status containers hold >= 6.02:1 contrast; errorContainer /
    // onErrorContainer holds >= 4.54:1 (WCAG AA) across light, paper, and dark.
    const tokens = computeThemeTokens(theme)
    for (const [name, value] of Object.entries(tokens)) {
      root.style.setProperty(name, value)
    }
    lastAppliedKey = key
  }

  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) {
    const surfaceColor = root.style.getPropertyValue('--mtrl-sys-color-surface').trim()
    if (surfaceColor) meta.setAttribute('content', surfaceColor)
  }
}
