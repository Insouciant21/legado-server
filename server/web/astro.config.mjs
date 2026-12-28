import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@astrojs/react'
import { AstroPWAIntegration } from '@vite-pwa/astro'
import { defineConfig } from 'astro/config'

const materialStylesDir = dirname(fileURLToPath(import.meta.resolve('material/styles/base-elements')))

const PWA_ACTIVATE_RELOAD = `
/* legado-activate-reload */
let legadoHasPriorWorker = false
self.addEventListener('install', () => {
  legadoHasPriorWorker = Boolean(self.registration && self.registration.active)
})
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim()
    if (!legadoHasPriorWorker) return
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    windows.forEach(client => {
      client.postMessage({ type: 'legado-sw-activated' })
    })
  })())
})
`

/**
 * `@vite-pwa/astro` generates `dist/sw.js` in its `astro:build:done` hook (after Vite's
 * bundle hooks have already closed). Register as an Astro integration ordered after
 * `AstroPWAIntegration` so the activation hook is actually appended to `dist/sw.js`.
 */
function pwaActivateReloadIntegration() {
  return {
    name: 'legado-pwa-activate-reload',
    hooks: {
      'astro:build:done': ({ dir }) => {
        const output = join(fileURLToPath(dir), 'sw.js')
        if (!existsSync(output)) return
        const current = readFileSync(output, 'utf8')
        if (!current.includes('legado-activate-reload')) {
          appendFileSync(output, PWA_ACTIVATE_RELOAD)
        }
      },
    },
  }
}

const manifest = {
  name: '阅读',
  short_name: '阅读',
  description: 'Legado 书源、搜书、书架与导出工具',
  lang: 'zh-CN',
  theme_color: '#121820',
  background_color: '#121820',
  display: 'standalone',
  orientation: 'any',
  scope: '/',
  start_url: '/',
  icons: [
    {
      src: '/pwa-192x192.svg',
      sizes: '192x192',
      type: 'image/svg+xml',
      purpose: 'any',
    },
    {
      src: '/pwa-512x512.svg',
      sizes: '512x512',
      type: 'image/svg+xml',
      purpose: 'any',
    },
    {
      src: '/maskable-icon-512x512.svg',
      sizes: '512x512',
      type: 'image/svg+xml',
      purpose: 'maskable',
    },
    {
      src: '/logo.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    },
    {
      src: '/favicon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    },
  ],
  shortcuts: [
    {
      name: '我的书架',
      short_name: '书架',
      url: '/library/',
    },
    {
      name: '书源管理',
      short_name: '书源',
      url: '/sources/',
    },
  ],
}

export default defineConfig({
  output: 'static',
  integrations: [
    react(),
    AstroPWAIntegration({
      registerType: 'autoUpdate',
      injectRegister: null,
      includeManifestIcons: false,
      manifest,
      generateSW: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico}'],
        globIgnores: ['**/OFL-*.txt'],
        navigateFallback: '/',
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/api/search/stream') ||
              url.pathname.startsWith('/api/v1/kindle/stream') ||
              url.pathname.startsWith('/api/v1/kindle/snapshot'),
            handler: 'NetworkOnly',
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/api/covers/'),
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'legado-covers',
              expiration: {
                maxEntries: 300,
                maxAgeSeconds: 30 * 24 * 60 * 60,
              },
            },
          },
          {
            // Font subsets are hashed under /_astro/ and loaded on demand via unicode-range;
            // cache only the subsets actually used instead of precaching the whole CJK family.
            urlPattern: ({ request }) => request.destination === 'font',
            handler: 'CacheFirst',
            options: {
              cacheName: 'legado-fonts',
              expiration: {
                maxEntries: 256,
                maxAgeSeconds: 365 * 24 * 60 * 60,
              },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
    pwaActivateReloadIntegration(),
  ],
  vite: {
    resolve: {
      alias: {
        '@material-base-elements-css': resolve(materialStylesDir, 'base-elements.css'),
        '@material-typography-css': resolve(materialStylesDir, 'typography.css'),
      },
    },
    build: {
      assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'material-css',
                test: /node_modules\/material\/dist\/elements\/css\//,
                priority: 30,
              },
              {
                name: 'material-overlays',
                test: /node_modules\/material\/dist\/(?:components|elements)\/(?:dialog|side-sheet|menu|sheet|popover)/,
                priority: 25,
              },
              {
                name: 'material-inputs',
                test: /node_modules\/material\/dist\/(?:components|elements)\/(?:text-field|select|slider|switch|checkbox|search)/,
                priority: 25,
              },
              {
                name: 'material-nav',
                test: /node_modules\/material\/dist\/(?:components|elements)\/(?:navigation-rail|navigation-bar|app-bar|tabs|list)/,
                priority: 25,
              },
              {
                name: 'material-actions',
                test: /node_modules\/material\/dist\/(?:components|elements)\/(?:button|button-group|icon-button|fab|extended-fab|split-button|toolbar|chips|card|progress|loading-indicator|divider)/,
                priority: 25,
              },
              {
                name: 'material-core',
                test: /node_modules\/material\/dist\//,
                priority: 15,
              },
            ],
          },
        },
      },
    },
    ssr: {
      noExternal: ['material'],
    },
    server: {
      proxy: {
        '/api': {
          target: process.env.LEGADO_BACKEND_URL || 'http://localhost:8080',
          ws: true,
        },
      },
    },
  },
})

