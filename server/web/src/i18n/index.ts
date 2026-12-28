import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zhCN from './locales/zh-CN.json'
import { DEFAULT_LOCALE, type SupportedLocale } from './types'

export * from './types'

export const resources = {
  'zh-CN': { translation: zhCN },
} as const

export function getInitialLocale(): SupportedLocale {
  return DEFAULT_LOCALE
}

const initialLocale = getInitialLocale()

// Synchronously update html lang attribute if document is available
if (typeof document !== 'undefined' && document.documentElement) {
  document.documentElement.lang = initialLocale
}

i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: initialLocale,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: ['zh-CN'],
    interpolation: {
      escapeValue: false,
    },
    react: {
      useSuspense: false,
    },
  })

export function getCurrentLocale(): SupportedLocale {
  return DEFAULT_LOCALE
}

export { i18n }
export default i18n
