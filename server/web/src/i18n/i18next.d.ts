import 'i18next'

declare module 'i18next' {
  interface CustomTypeOptions {
    // Keep v26 typing where `t` is assignable to `(key: string, options?: any) => string`
    // helpers (e.g. SourceGroupManagerModal); runtime options are validated by callers.
    strictInterpolationChecks: false
  }
}
