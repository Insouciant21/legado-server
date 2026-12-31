import { useEffect, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { api, BookshelfExportRequest, BookshelfExportStatus, BookshelfItem } from './api'
import { Icon } from './icons'

type Props = {
  item: BookshelfItem
  onClose: () => void
}

export function BookExportModal({ item, onClose }: Props) {
  const [format, setFormat] = useState<'txt' | 'epub'>('epub')
  const [parallel, setParallel] = useState(false)
  const [useReplace, setUseReplace] = useState(true)
  const [includeChapterTitle, setIncludeChapterTitle] = useState(true)
  const [epubScope, setEpubScope] = useState('')
  const [epubSize, setEpubSize] = useState('1')
  const [charset, setCharset] = useState('UTF-8')
  const [job, setJob] = useState<BookshelfExportStatus | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!job || job.status === 'ready' || job.status === 'failed') return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api.bookshelfExportStatus(job.jobId, controller.signal)
        .then(setJob)
        .catch(err => {
          if (!controller.signal.aborted) {
            const message = err instanceof Error ? err.message : '查询导出进度失败'
            setError(message)
            setJob(current => current ? { ...current, status: 'failed', message } : current)
          }
        })
    }, 800)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [job])

  const start = async () => {
    if (starting) return
    setStarting(true)
    setError('')
    setJob(null)
    const parsedSize = Math.max(1, Number(epubSize) || 1)
    const request: BookshelfExportRequest = {
      sourceId: item.sourceId,
      bookUrl: item.bookUrl,
      format,
      parallel,
      useReplace,
      includeChapterTitle,
      epubSize: parsedSize,
      charset,
      ...(format === 'epub' && epubScope.trim() ? { epubScope: epubScope.trim() } : {}),
    }
    try {
      setJob(await api.startBookshelfExport(request))
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动导出失败')
    } finally {
      setStarting(false)
    }
  }

  const progress = job && job.selectedChapters > 0
    ? Math.min(100, Math.round(job.processedChapters / job.selectedChapters * 100))
    : 0
  const exporting = Boolean(job && !['ready', 'failed'].includes(job.status))

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">{`导出 · ${item.name}`}</div>
      <div className="m3-dialog-body">
        <div className="m3-stack m3-gap-3-5">
          <M3eSegmentedButton
            className="m3-connected-group m3-connected-group-full"
            style={{ width: '100%' }}
          >
            {(
              [
                { value: 'epub', label: 'EPUB' },
                { value: 'txt', label: 'TXT' },
              ] as ReadonlyArray<{
                value: 'epub' | 'txt'
                label: string
                icon?: ReactNode
                disabled?: boolean
              }>
            ).map(option => (
              <M3eButtonSegment
                key={option.value}
                value={option.value}
                checked={option.value === format}
                disabled={option.disabled}
                onBeforeInput={e => e.preventDefault()}
                onClick={() => {
                  if (option.disabled) return
                  if (option.value !== format) {
                    if (exporting) return
                    setFormat(option.value)
                  }
                }}
              >
                {option.icon ? <span slot="icon">{option.icon}</span> : null}
                {option.label}
              </M3eButtonSegment>
            ))}
          </M3eSegmentedButton>

          {format === 'txt' ? (
            <div className="m3-grid-2">
              <M3eDropdown
                label="文件编码"
                value={charset}
                aria-label="文件编码"
                className="m3-select-inner"
                style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
                onChange={e => {
                  const value = (e.currentTarget as M3eDropdownElement).value
                  const nextValue = typeof value === 'string' ? value : ''
                  if (nextValue !== charset) {
                    setCharset(nextValue || 'UTF-8')
                  }
                }}
              >
                {(
                  [
                    { value: 'UTF-8', label: 'UTF-8' },
                    { value: 'GB18030', label: 'GB18030' },
                    { value: 'GBK', label: 'GBK' },
                    { value: 'UTF-16LE', label: 'UTF-16LE' },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
              <div className="m3-row" style={{ alignItems: 'center' }}>
                <label className="m3-control-label">
                  <M3eCheckbox
                    checked={includeChapterTitle}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="包含章节标题"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setIncludeChapterTitle(!includeChapterTitle)
                    }}
                  />
                  <span>{'包含章节标题'}</span>
                </label>
              </div>
            </div>
          ) : (
            <div className="m3-grid-2">
              <M3eTextField
                type="text"
                value={epubScope}
                label="章节范围"
                placeholder="1-20,25,30-40（留空全本）"
                onInput={event => setEpubScope?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextField>
              <M3eTextField
                type="text"
                value={epubSize}
                label="单文件章节数"
                onInput={event => setEpubSize?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
                {...({ min: String(1), inputmode: 'decimal' } as Record<string, string | undefined>)}
              ></M3eTextField>
            </div>
          )}

          <div className="m3-row-wrap m3-gap-4">
            <label className="m3-control-label">
              <M3eCheckbox
                checked={parallel}
                onBeforeInput={e => e.preventDefault()}
                aria-label="并发下载"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setParallel(!parallel)
                }}
              />
              <span>{'并发下载'}</span>
            </label>
            <label className="m3-control-label">
              <M3eCheckbox
                checked={useReplace}
                onBeforeInput={e => e.preventDefault()}
                aria-label="净化规则"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setUseReplace(!useReplace)
                }}
              />
              <span>{'净化规则'}</span>
            </label>
          </div>

          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
            </div>
          )}

          {job && (
            <div className="m3-surface-box m3-stack m3-gap-2-5">
              <div className="m3-between">
                <span className="m3-title-sm">{job.message}</span>
                <span
                  className={[
                    'm3-tag',
                    'm3-tag-' + 'tonal',
                    'm3-tag-' +
                      (job.status === 'failed' ? 'error' : job.status === 'ready' ? 'success' : 'primary'),
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <span className="m3-tag-label">
                    {job.processedChapters}/{job.selectedChapters || '?'} 章
                  </span>
                </span>
              </div>
              <M3eLinearProgressIndicator
                variant="wavy"
                mode={exporting && progress === 0 ? 'indeterminate' : 'determinate'}
                value={progress}
                max={100}
                style={{ width: '100%' }}
              />
              <span className="m3-body-xs m3-muted">
                单书章节并发 {job.chapterConcurrency} · 多书串行 {job.bookConcurrency}
                {job.failedChapters > 0 ? ` · 失败 ${job.failedChapters} 章` : ''}
                {job.imageFailures > 0 ? ` · 图片失败 ${job.imageFailures} 张` : ''}
              </span>
              {job.files.length > 0 && (
                <div className="m3-row-wrap">
                  {job.files.map(file => (
                    <a
                      key={file.fileId}
                      href={file.downloadUrl}
                      data-tone={'primary'}
                      className={[
                        'm3-btn-link',
                        'm3-btn-link-' + 'tonal',
                        'm3-btn-link-' + 'primary',
                        'm3-btn-xs',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span slot="icon" className="m3-slot-icon">
                        {<Icon name="download" size={14} />}
                      </span>
                      {file.fileName}
                    </a>
                  ))}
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
              variant="outlined"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn"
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
              loading={starting || exporting}
              disabled={starting || exporting}
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || starting || exporting || starting || exporting) return
                void start()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              <span slot="icon" className="m3-slot-icon">
                {<Icon name="download" size={16} />}
              </span>
              {starting ? '正在创建任务…' : exporting ? '正在导出…' : '开始导出'}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}
