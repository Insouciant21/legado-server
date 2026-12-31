import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { M3eButton } from '@m3e/react/button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eSearchBar } from '@m3e/react/search'
import { Icon } from './icons'

export interface SearchBoxProps {
  keyword: string
  loading: boolean
  onChange: (keyword: string) => void
  onSubmit: () => void
  onStop: () => void
}

export function FilterSearch({
  value,
  onChange,
  placeholder,
  label = placeholder,
  className,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  label?: string
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <M3eSearchBar
      className={className ? `m3-filter-search ${className}` : 'm3-filter-search'}
      clearable
      clearLabel={t('common.clear', '清空')}
      onClear={() => onChange('')}
    >
      <Icon slot="leading" name="search" size={18} />
      <input
        slot="input"
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        autoComplete="off"
        onChange={event => onChange(event.currentTarget.value)}
      />
    </M3eSearchBar>
  )
}

export function SearchBox({ keyword, loading, onChange, onSubmit, onStop }: SearchBoxProps) {
  const { t } = useTranslation()
  const composingRef = useRef(false)
  const canSubmit = keyword.trim().length > 0
  const placeholder = t('library.searchPlaceholder', '输入书名或作者')

  const triggerSubmit = (value = keyword) => {
    if (value.trim().length > 0 && !loading) onSubmit()
  }

  return (
    <form
      className="m3-search-form"
      onSubmit={event => {
        event.preventDefault()
        triggerSubmit()
      }}
    >
      <M3eSearchBar
        className="m3-search-control"
        clearable
        clearLabel={t('common.clear', '清空')}
        onClear={() => {
          composingRef.current = false
          onChange('')
        }}
        style={{ '--m3e-search-bar-width': '100%', minWidth: 0, width: '100%' } as React.CSSProperties}
      >
        <Icon slot="leading" name="search" size={20} />
        <input
          slot="input"
          type="search"
          value={keyword}
          placeholder={placeholder}
          aria-label={placeholder}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onChange={event => {
            const next = event.currentTarget.value
            onChange(next)
            if (next === '') {
              // Clearing via native search input / clear affordance
              composingRef.current = false
            }
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !composingRef.current) {
              event.preventDefault()
              triggerSubmit(event.currentTarget.value)
            }
          }}
        />
      </M3eSearchBar>
      {loading && (
        <span
          className="m3-search-spinner"
          role="status"
          aria-label={t('library.searching', '正在搜索')}
          style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}
        >
          <M3eLoadingIndicator
            style={
              {
                '--m3e-loading-indicator-active-indicator-size': '20px',
                '--m3e-loading-indicator-container-size': '20px',
                width: 20,
                height: 20,
              } as React.CSSProperties
            }
          />
        </span>
      )}
      {loading ? (
        <M3eButton
          type="button"
          size="small"
          variant="tonal"
          data-tone="danger"
          className="m3-btn m3-btn-sm"
          onClick={() => onStop()}
          style={{ flexShrink: 0 }}
        >
          <Icon slot="icon" name="stop" size={14} />
          {t('library.stopSearch', '停止')}
        </M3eButton>
      ) : (
        <M3eButton
          type="submit"
          size="small"
          variant="filled"
          className="m3-btn m3-btn-sm"
          disabled={!canSubmit}
          style={{ flexShrink: 0 }}
        >
          {t('library.startSearch', '搜索')}
        </M3eButton>
      )}
    </form>
  )
}
