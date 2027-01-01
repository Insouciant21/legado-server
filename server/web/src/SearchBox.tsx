import { M3eIcon } from '@m3e/react/icon'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { M3eButton } from '@m3e/react/button'
import { M3eSearchBar } from '@m3e/react/search'
import './icons'

export interface SearchBoxProps {
  keyword: string
  loading: boolean
  onChange: (keyword: string) => void
  onSubmit: () => void
  onStop: () => void
}

export function SearchBox({ keyword, loading, onChange, onSubmit, onStop }: SearchBoxProps) {
  const { t } = useTranslation()
  const composingRef = useRef(false)
  const canSubmit = keyword.trim().length > 0
  const placeholder = t('library.searchPlaceholder', '输入书名或作者')

  const triggerSubmit = (value = keyword) => {
    // Submitting while a search is running cancels the current WebSocket and starts a new query.
    if (value.trim().length > 0) onSubmit()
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
        className="lgw-search-bar lgw-search-wide"
        clearable
        clearLabel={t('common.clear', '清空')}
        onClear={() => {
          composingRef.current = false
          onChange('')
        }}
      >
        <M3eIcon variant="rounded" name="search" slot="leading" />
        <input
          slot="input"
          type="text"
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
      {loading ? (
        <M3eButton
          type="button"
          variant="tonal"
          className="lgw-search-submit-btn"
          data-tone="danger"
          aria-label={t('library.stopSearch', '停止搜索')}
          onClick={() => onStop()}
          style={{ flexShrink: 0 }}
        >
          <M3eIcon variant="rounded" name="stop" slot="icon" />
          {t('library.stopSearch', '停止搜索')}
        </M3eButton>
      ) : (
        <M3eButton
          type="submit"
          variant="filled"
          className="lgw-search-submit-btn"
          disabled={!canSubmit}
          style={{ flexShrink: 0 }}
        >
          {t('library.startSearch', '搜索')}
        </M3eButton>
      )}
    </form>
  )
}
