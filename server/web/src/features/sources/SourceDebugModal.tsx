import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eFilterChip } from '@m3e/react/chips'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { api, SourceCheckResult } from '../../api'
import { Icon } from '../../icons'

const STEP_LABELS: Record<string, string> = {
  domain: '域名可达',
  search: '搜索',
  discovery: '发现',
  info: '详情',
  category: '目录',
  toc: '目录',
  content: '正文',
}

export function SourceDebugModal({
  open,
  sourceId,
  sourceName,
  defaultKeyword,
  hasExplore,
  onClose,
  onApplied,
}: {
  open: boolean
  sourceId: string | null
  sourceName: string
  defaultKeyword?: string
  hasExplore?: boolean
  onClose: () => void
  onApplied?: () => void
}) {
  const [keyword, setKeyword] = useState(defaultKeyword || '我的')
  const [checkSearch, setCheckSearch] = useState(true)
  const [checkDiscovery, setCheckDiscovery] = useState(Boolean(hasExplore))
  const [checkInfo, setCheckInfo] = useState(true)
  const [checkCategory, setCheckCategory] = useState(true)
  const [checkContent, setCheckContent] = useState(true)
  const [checkDomain, setCheckDomain] = useState(false)
  const [applyResult, setApplyResult] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<SourceCheckResult | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setKeyword(defaultKeyword?.trim() || '我的')
    setCheckDiscovery(Boolean(hasExplore))
    setResult(null)
    setError('')
  }, [open, sourceId, defaultKeyword, hasExplore])

  const runDebug = async () => {
    if (!sourceId) return
    setRunning(true)
    setError('')
    setResult(null)
    try {
      const resp = await api.checkSources([sourceId], {
        keyword: keyword.trim() || null,
        checkDomain,
        checkSearch,
        checkDiscovery,
        checkInfo,
        checkCategory,
        checkContent,
        applyResult,
        writeErrorComment: applyResult,
      })
      const first = resp.results[0] ?? null
      setResult(first)
      if (applyResult && first?.applied) {
        onApplied?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '调试执行失败')
    } finally {
      setRunning(false)
    }
  }

  return (
    <M3eDialog
      open={open}
      className="m3-dialog m3-dialog-lg  "
      onClosed={() => {
        if (open) onClose()
      }}
    >
      <div slot="header" className="m3-dialog-header-slot">{`调试 · ${sourceName}`}</div>
      <div className="m3-dialog-body">
        <div className="m3-stack m3-gap-3-5">
          <div className="m3-row" style={{ gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px' }}>
              <M3eTextField
                type="text"
                value={keyword}
                label="测试关键字"
                placeholder="我的"
                onInput={event => setKeyword?.((event.currentTarget as M3eTextFieldElement).value)}
                onKeyDown={e => {
                  if (e.defaultPrevented) return
                  if (e.key === 'Enter' && !running) void runDebug()
                }}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>
            </div>
            <label className="m3-control-label">
              <M3eCheckbox
                checked={applyResult}
                onBeforeInput={e => e.preventDefault()}
                aria-label="写回失效分组与耗时"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setApplyResult(!applyResult)
                }}
              />
              <span>{'写回失效分组与耗时'}</span>
            </label>
          </div>

          <div role="group" className="m3-chip-set-inline" aria-label="调试检查项">
            {[
              { key: 'search', label: '搜索', selected: checkSearch, onClick: () => setCheckSearch(v => !v) },
              {
                key: 'discovery',
                label: '发现',
                selected: checkDiscovery,
                onClick: () => setCheckDiscovery(v => !v),
              },
              { key: 'info', label: '详情', selected: checkInfo, onClick: () => setCheckInfo(v => !v) },
              {
                key: 'category',
                label: '目录',
                selected: checkCategory,
                onClick: () => setCheckCategory(v => !v),
              },
              {
                key: 'content',
                label: '正文',
                selected: checkContent,
                onClick: () => setCheckContent(v => !v),
              },
              { key: 'domain', label: '域名', selected: checkDomain, onClick: () => setCheckDomain(v => !v) },
            ].map(item => (
              <M3eFilterChip
                key={item.key}
                selected={item.selected}
                onBeforeInput={event => event.preventDefault()}
                onClick={item.onClick}
              >
                {item.label}
              </M3eFilterChip>
            ))}
          </div>

          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
            </div>
          )}

          {result && (
            <div className="m3-stack">
              <div className="m3-between m3-wrap m3-gap-2">
                <div className="m3-row-wrap m3-gap-1-5">
                  <span
                    className={['m3-tag', 'm3-tag-' + 'tonal', 'm3-tag-' + (result.ok ? 'success' : 'error')]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <span className="m3-tag-label">{result.ok ? '全部通过' : '存在失败'}</span>
                  </span>
                  <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                    <span className="m3-tag-label">{result.respondTimeMs} ms</span>
                  </span>
                  <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                    <span className="m3-tag-label">关键字：{result.keyword}</span>
                  </span>
                  {result.invalidGroups.map(g => (
                    <span key={g} className="m3-tag m3-tag-tonal m3-tag-warning">
                      <span className="m3-tag-label">{g}</span>
                    </span>
                  ))}
                </div>
              </div>

              {result.error && (
                <div className="m3-card m3-alert-card m3-alert-error">
                  <div role="alert" className="m3-alert">
                    <div className="m3-alert-body">
                      <div className="m3-alert-content">
                        <div className="m3-mono" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
                          {result.error}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="m3-debug-steps">
                {result.steps.map((step, idx) => (
                  <div
                    key={`${step.step}-${idx}`}
                    className="m3-debug-step"
                    data-ok={step.ok ? 'true' : 'false'}
                  >
                    <div className="m3-between m3-gap-2">
                      <div className="m3-row m3-gap-1-5">
                        <Icon name={step.ok ? 'checkCircle' : 'alert'} size={15} />
                        <span className="m3-title-sm">{STEP_LABELS[step.step] ?? step.step}</span>
                      </div>
                      <span className="m3-body-xs m3-muted m3-mono">{step.elapsedMs} ms</span>
                    </div>
                    {step.message && (
                      <div
                        className="m3-body-xs m3-mono"
                        style={{ marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
                      >
                        {step.message}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {result.book && (
                <div className="m3-surface-box m3-stack" style={{ gap: 4, padding: 12 }}>
                  <div className="m3-row-wrap">
                    <span className="m3-title-sm">{result.book.name}</span>
                    {result.book.author && <span className="m3-body-xs m3-muted">{result.book.author}</span>}
                    {result.book.chapterCount > 0 && (
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                        <span className="m3-tag-label">{result.book.chapterCount} 章</span>
                      </span>
                    )}
                  </div>
                  {result.book.firstChapter && (
                    <div className="m3-body-xs m3-muted">首章：{result.book.firstChapter}</div>
                  )}
                  <div className="m3-body-xs m3-muted m3-mono m3-truncate">{result.book.bookUrl}</div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              关闭
            </M3eButton>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={running}
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || running) return
                void runDebug()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              <span slot="icon" className="m3-slot-icon">
                {<Icon name="play" size={14} />}
              </span>
              {running ? '执行中' : '开始调试'}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
