import { useState } from 'react'
import type { ReactNode } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import { M3eSlider, M3eSliderThumb } from '@m3e/react/slider'
import { useTranslation } from 'react-i18next'

export const MIN_BOOK_CACHE_CONCURRENCY = 1
export const MAX_BOOK_CACHE_CONCURRENCY = 9
export const DEFAULT_BOOK_CACHE_CONCURRENCY = MAX_BOOK_CACHE_CONCURRENCY

const CACHE_CONCURRENCY_STORAGE_KEY = 'legado-book-cache-concurrency-v1'
const PRESETS = [1, 3, 6, 9] as const

function normalizeConcurrency(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_BOOK_CACHE_CONCURRENCY
  return Math.max(
    MIN_BOOK_CACHE_CONCURRENCY,
    Math.min(MAX_BOOK_CACHE_CONCURRENCY, Math.round(value as number)),
  )
}

export function loadPreferredCacheConcurrency(): number {
  try {
    const raw = window.localStorage.getItem(CACHE_CONCURRENCY_STORAGE_KEY)
    return raw == null ? DEFAULT_BOOK_CACHE_CONCURRENCY : normalizeConcurrency(Number(raw))
  } catch {
    return DEFAULT_BOOK_CACHE_CONCURRENCY
  }
}

export function savePreferredCacheConcurrency(value: number) {
  const normalized = normalizeConcurrency(value)
  try {
    window.localStorage.setItem(CACHE_CONCURRENCY_STORAGE_KEY, String(normalized))
  } catch {
    // ignore storage errors
  }
}

export function CacheConcurrencyDialog({
  bookName,
  initialConcurrency,
  busy = false,
  onCancel,
  onConfirm,
}: {
  bookName: string
  initialConcurrency?: number
  busy?: boolean
  onCancel: () => void
  onConfirm: (chapterConcurrency: number) => void
}) {
  const { t } = useTranslation()
  const [chapterConcurrency, setChapterConcurrency] = useState(() =>
    normalizeConcurrency(initialConcurrency ?? loadPreferredCacheConcurrency()),
  )

  const levelLabel = chapterConcurrency <= 2
    ? '稳妥'
    : chapterConcurrency <= 5
      ? '均衡'
      : '高速'

  const confirm = () => {
    const normalized = normalizeConcurrency(chapterConcurrency)
    savePreferredCacheConcurrency(normalized)
    onConfirm(normalized)
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-sm  " disableClose={busy} onClosed={onCancel}>
      <div slot="header" className="m3-dialog-header-slot">
        {t('shelf.cacheConcurrencyTitle', '章节并发数')}
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack m3-gap-4">
          <div className="m3-between">
            <span className="m3-body-sm m3-truncate m3-medium">{bookName}</span>
            <span className="m3-tag m3-tag-tonal m3-tag-primary">
              <span className="m3-tag-label">
                {chapterConcurrency} 并发 · {levelLabel}
              </span>
            </span>
          </div>

          <M3eSlider
            min={MIN_BOOK_CACHE_CONCURRENCY}
            max={MAX_BOOK_CACHE_CONCURRENCY}
            step={1}
            labelled
            discrete
            disabled={busy}
            aria-label="章节并发数"
            className="m3-slider m3-concurrency-slider"
            style={{ width: '100%' }}
            onInput={e => {
              const value = (e.target as unknown as { value: number | null }).value
              if (value != null && Number.isFinite(Number(value)) && Number(value) !== chapterConcurrency) {
                setChapterConcurrency(Number(value))
              }
            }}
          >
            <M3eSliderThumb value={chapterConcurrency} />
          </M3eSlider>

          <M3eSegmentedButton
            className="m3-connected-group m3-connected-group-full"
            style={{ width: '100%' }}
          >
            {(
              PRESETS.map(v => ({ value: String(v), label: `${v}`, disabled: busy })) as ReadonlyArray<{
                value: string
                label: string
                icon?: ReactNode
                disabled?: boolean
              }>
            ).map(option => (
              <M3eButtonSegment
                key={option.value}
                value={option.value}
                checked={
                  option.value ===
                  (PRESETS.includes(chapterConcurrency as (typeof PRESETS)[number])
                    ? String(chapterConcurrency)
                    : '')
                }
                disabled={option.disabled}
                onBeforeInput={e => e.preventDefault()}
                onClick={() => {
                  if (option.disabled) return
                  if (
                    option.value !==
                    (PRESETS.includes(chapterConcurrency as (typeof PRESETS)[number])
                      ? String(chapterConcurrency)
                      : '')
                  ) {
                    if (!busy && option.value) setChapterConcurrency(Number(option.value))
                  }
                }}
              >
                {option.icon ? <span slot="icon">{option.icon}</span> : null}
                {option.label}
              </M3eButtonSegment>
            ))}
          </M3eSegmentedButton>
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              disabled={busy}
              data-tone="neutral"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || busy) return
                onCancel?.()
              }}
            >
              {t('common.cancel', '取消')}
            </M3eButton>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={busy}
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || busy) return
                confirm?.()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {busy ? t('shelf.startingCache', '启动中…') : '开始缓存'}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
