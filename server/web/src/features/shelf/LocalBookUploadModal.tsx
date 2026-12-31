import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDivider } from '@m3e/react/divider'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { useTranslation } from 'react-i18next'
import { api, type LocalBookImportItem, type LocalBookImportJobStatus } from '../../api'
import { Icon } from '../../icons'
import {
  formatFileSize,
  isSupportedLocalFile,
  LOCAL_BOOK_ACCEPT,
  LOCAL_BOOK_FORMATS_LABEL,
  type LocalDeliveryMode,
  type LocalDuplicateAction,
  normalizeLocalExt,
  RAW_DELIVERY_FORMATS_LABEL,
} from '../../localBook'
import { toast } from '../../Toast'

type Props = {
  open: boolean
  initialFiles?: File[]
  onClose: () => void
  onImported: () => Promise<void> | void
}

export function LocalBookUploadModal({ open, initialFiles, onClose, onImported }: Props) {
  const { t } = useTranslation()
  const [files, setFiles] = useState<File[]>([])
  const [deliveryMode, setDeliveryMode] = useState<LocalDeliveryMode>('raw_file')
  const [duplicateAction, setDuplicateAction] = useState<LocalDuplicateAction>('skip')
  const [dragOver, setDragOver] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'uploading' | 'processing' | 'done'>('idle')
  const [uploadPercent, setUploadPercent] = useState(0)
  const [jobStatus, setJobStatus] = useState<LocalBookImportJobStatus | null>(null)
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [pollPaused, setPollPaused] = useState(false)
  const [error, setError] = useState('')
  const [replacingIndex, setReplacingIndex] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const pollTimerRef = useRef<number | null>(null)
  const pollFailuresRef = useRef(0)
  const mountedRef = useRef(true)
  const generationRef = useRef(0)
  // 不可变按提交顺序保存文件数组，与服务端 results 按下标严格一一对应，避免同名文件互相覆盖
  const uploadedFilesRef = useRef<File[]>([])

  const clearPoll = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      clearPoll()
    }
  }, [])

  useEffect(() => {
    generationRef.current += 1
    clearPoll()
    if (!open) return
    setPhase('idle')
    setUploadPercent(0)
    setJobStatus(null)
    setActiveJobId(null)
    setPollPaused(false)
    pollFailuresRef.current = 0
    setError('')
    setReplacingIndex(null)
    uploadedFilesRef.current = []
    if (initialFiles && initialFiles.length > 0) {
      const supported = initialFiles.filter(f => isSupportedLocalFile(f.name))
      const rejected = initialFiles.length - supported.length
      if (rejected > 0) {
        setError(`已忽略 ${rejected} 个不支持格式的文件（仅支持 ${LOCAL_BOOK_FORMATS_LABEL}）`)
      }
      setFiles(supported)
    } else {
      setFiles([])
    }
  }, [open, initialFiles])

  const appendFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming)
    const supported = arr.filter(f => isSupportedLocalFile(f.name))
    const rejected = arr.length - supported.length
    if (rejected > 0) {
      toast.warning(`已跳过 ${rejected} 个不支持格式的文件（支持 ${LOCAL_BOOK_FORMATS_LABEL}）`)
    }
    if (supported.length === 0) return
    setFiles(prev => {
      const existingKeys = new Set(prev.map(f => `${f.name}:${f.size}:${f.lastModified}`))
      const next = [...prev]
      for (const f of supported) {
        const key = `${f.name}:${f.size}:${f.lastModified}`
        if (!existingKeys.has(key)) {
          existingKeys.add(key)
          next.push(f)
        }
      }
      return next
    })
    setError('')
  }

  const removeFileAt = (index: number) => {
    setFiles(prev => prev.filter((_, idx) => idx !== index))
  }

  const busy = phase === 'uploading' || (phase === 'processing' && !pollPaused) || replacingIndex !== null
  const inputsLocked = phase !== 'idle' || replacingIndex !== null

  const finishJob = async (status: LocalBookImportJobStatus, gen: number) => {
    if (!mountedRef.current || generationRef.current !== gen) return
    clearPoll()
    pollFailuresRef.current = 0
    setPollPaused(false)
    setJobStatus(status)
    setPhase('done')
    const added = status.imported + status.replaced
    if (added > 0) {
      toast.success(
        status.replaced > 0
          ? `导入完成：新增 ${status.imported} 本，替换 ${status.replaced} 本`
          : `成功导入 ${status.imported} 本本地书籍`,
      )
      await onImported()
    } else if (status.duplicated > 0 && status.failed === 0) {
      toast.info(`检测到 ${status.duplicated} 本重复文件，已跳过`)
    }
    if (status.state === 'failed') {
      const msg = status.error || '导入任务执行失败，请检查文件后重试'
      setError(msg)
      toast.error(msg)
    } else if (status.failed > 0) {
      toast.error(`${status.failed} 个文件导入失败，请查看详情`)
    }
  }

  const schedulePoll = (jobId: string, gen: number, delayMs = 600) => {
    clearPoll()
    pollTimerRef.current = window.setTimeout(() => {
      if (!mountedRef.current || generationRef.current !== gen) return
      void api.getLocalBookImportJob(jobId).then(latest => {
        if (!mountedRef.current || generationRef.current !== gen) return
        pollFailuresRef.current = 0
        setPollPaused(false)
        setError('')
        setJobStatus(latest)
        if (latest.state === 'completed' || latest.state === 'failed') {
          void finishJob(latest, gen)
        } else {
          schedulePoll(jobId, gen)
        }
      }).catch(err => {
        if (!mountedRef.current || generationRef.current !== gen) return
        clearPoll()
        const failures = pollFailuresRef.current + 1
        pollFailuresRef.current = failures
        // 暂时性网络异常自动退避重试；重试耗尽后保持 processing 与原 jobId，避免切回 idle 诱发重复上传
        if (failures <= 4) {
          schedulePoll(jobId, gen, Math.min(4000, failures * 1000))
          return
        }
        setPollPaused(true)
        setError(err instanceof Error ? `${err.message}（服务端任务仍在执行，可点击重试查询）` : '查询导入任务状态失败，请点击重试查询')
      })
    }, delayMs)
  }

  const handleResumePoll = () => {
    if (!activeJobId || phase !== 'processing') return
    pollFailuresRef.current = 0
    setPollPaused(false)
    setError('')
    schedulePoll(activeJobId, generationRef.current, 100)
  }

  const handleStartUpload = async () => {
    if (files.length === 0 || busy || phase === 'processing') return
    const gen = ++generationRef.current
    clearPoll()
    pollFailuresRef.current = 0
    setPollPaused(false)
    setActiveJobId(null)
    setError('')
    setPhase('uploading')
    setUploadPercent(0)
    setJobStatus(null)
    const snapshotFiles = [...files]
    uploadedFilesRef.current = snapshotFiles

    try {
      const initial = await api.startLocalBookImportJob(snapshotFiles, {
        deliveryMode,
        duplicateAction,
        onProgress: (_loaded, _total, percent) => {
          if (mountedRef.current && generationRef.current === gen) {
            setUploadPercent(percent)
          }
        },
      })
      if (!mountedRef.current || generationRef.current !== gen) return
      setUploadPercent(100)
      setActiveJobId(initial.jobId)
      setJobStatus(initial)
      if (initial.state === 'completed' || initial.state === 'failed') {
        await finishJob(initial, gen)
        return
      }
      setPhase('processing')
      schedulePoll(initial.jobId, gen)
    } catch (err) {
      if (!mountedRef.current || generationRef.current !== gen) return
      setPhase('idle')
      setError(err instanceof Error ? err.message : t('shelf.importLocalBooksFailed', '导入本地书籍失败'))
    }
  }

  const handleReplaceDuplicate = async (resultIndex: number, item: LocalBookImportItem) => {
    const file = uploadedFilesRef.current[resultIndex]
    if (phase !== 'done' || !file || replacingIndex !== null) return
    const gen = generationRef.current
    setReplacingIndex(resultIndex)
    try {
      const resp = await api.importLocalBooks([file], {
        deliveryMode,
        duplicateAction: 'replace',
        replaceBookUrl: item.existingBookUrl || item.bookUrl,
        expectedReplaceSha256: item.existingSha256 || item.sha256,
      })
      if (!mountedRef.current || generationRef.current !== gen) return
      const updatedItem = resp.results[0]
      if (updatedItem) {
        setJobStatus(prev => {
          if (!prev) return prev
          const nextResults = prev.results.map((r, idx) => (idx === resultIndex ? updatedItem : r))
          return {
            ...prev,
            results: nextResults,
            replaced: nextResults.filter(r => r.status === 'replaced').length,
            duplicated: nextResults.filter(r => r.status === 'duplicate').length,
            failed: nextResults.filter(r => r.status === 'failed').length,
          }
        })
        if (updatedItem.success) {
          toast.success(`已替换《${updatedItem.name || item.filename}》并保留原阅读进度`)
          await onImported()
        } else {
          toast.error(updatedItem.error || '替换失败')
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        toast.error(err instanceof Error ? err.message : '替换文件失败')
      }
    } finally {
      if (mountedRef.current) setReplacingIndex(null)
    }
  }

  const totalSize = files.reduce((sum, f) => sum + f.size, 0)

  return (
    <M3eDialog
      open={open}
      className="m3-dialog m3-dialog-lg  "
      disableClose={busy}
      onClosed={() => {
        if (open) onClose()
      }}
    >
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between">
            <div className="m3-row m3-gap-2">
              <Icon name="upload" size={18} />
              <span>{t('shelf.importLocalTitle', '导入本地电子书')}</span>
            </div>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={busy}
              aria-label={t('common.close', '关闭')}
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || busy) return
                onClose?.()
              }}
            >
              <Icon name="close" size={18} />
            </M3eIconButton>
          </div>
        }
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack" style={{ gap: 14 }}>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={LOCAL_BOOK_ACCEPT}
            style={{ display: 'none' }}
            onChange={e => {
              if (e.target.files && e.target.files.length > 0) {
                appendFiles(e.target.files)
                e.target.value = ''
              }
            }}
          />

          {phase !== 'done' && (
            <div
              onDragOver={e => {
                e.preventDefault()
                e.stopPropagation()
                if (!inputsLocked) setDragOver(true)
              }}
              onDragLeave={e => {
                e.stopPropagation()
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false)
              }}
              onDrop={e => {
                e.preventDefault()
                e.stopPropagation()
                setDragOver(false)
                if (!inputsLocked && e.dataTransfer.files?.length) appendFiles(e.dataTransfer.files)
              }}
              onClick={() => {
                if (!inputsLocked) inputRef.current?.click()
              }}
              style={{
                border: `1.5px dashed ${dragOver ? 'var(--md-sys-color-primary)' : 'var(--md-sys-color-outline-variant)'}`,
                background: dragOver
                  ? 'var(--md-sys-color-primary-container)'
                  : 'var(--md-sys-color-surface-container-low)',
                borderRadius: 12,
                padding: '20px 16px',
                textAlign: 'center',
                cursor: inputsLocked ? 'default' : 'pointer',
                transition: 'border-color 120ms ease, background-color 120ms ease',
              }}
            >
              <div className="m3-stack" style={{ gap: 6, alignItems: 'center' }}>
                <Icon name="importFile" size={26} />
                <div className="m3-title-sm">点击选择或拖拽电子书文件到这里</div>
                <div className="m3-body-xs m3-muted">
                  支持 {LOCAL_BOOK_FORMATS_LABEL}（单文件最大支持 250 MB，自动 SHA-256 去重与安全校验）
                </div>
              </div>
            </div>
          )}

          <div className="m3-grid-2">
            <M3eDropdown
              label="Kindle 同步方式"
              value={deliveryMode}
              disabled={inputsLocked}
              aria-label="Kindle 同步方式"
              className="m3-select-inner"
              style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
              onChange={e => {
                const value = (e.currentTarget as M3eDropdownElement).value
                const nextValue = typeof value === 'string' ? value : ''
                if (nextValue !== deliveryMode) {
                  setDeliveryMode(nextValue as LocalDeliveryMode)
                }
              }}
            >
              {(
                [
                  { value: 'raw_file', label: '原文件直传（默认，保留原排版与插图）' },
                  { value: 'parsed_epub', label: '重新打包为纯文本 EPUB（可选）' },
                ] as Array<{ value: string; label: string; disabled?: boolean }>
              ).map(opt => (
                <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                  {opt.label}
                </M3eOption>
              ))}
            </M3eDropdown>
            <M3eDropdown
              label="重复文件处理"
              value={duplicateAction}
              disabled={inputsLocked}
              aria-label="重复文件处理"
              className="m3-select-inner"
              style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
              onChange={e => {
                const value = (e.currentTarget as M3eDropdownElement).value
                const nextValue = typeof value === 'string' ? value : ''
                if (nextValue !== duplicateAction) {
                  setDuplicateAction(nextValue as LocalDuplicateAction)
                }
              }}
            >
              {(
                [
                  { value: 'skip', label: '跳过重复文件（默认）' },
                  { value: 'replace', label: '替换同 SHA 原文件并保留阅读进度' },
                  { value: 'keep_both', label: '作为新书同时保留' },
                ] as Array<{ value: string; label: string; disabled?: boolean }>
              ).map(opt => (
                <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                  {opt.label}
                </M3eOption>
              ))}
            </M3eDropdown>
          </div>

          <div className="m3-body-xs m3-muted">
            说明：{RAW_DELIVERY_FORMATS_LABEL} 默认将源文件原样推送给 Kindle KOReader；TXT / UMD 自动生成精简
            EPUB。PDF 与漫画归档不支持重打包。
          </div>

          {files.length > 0 && phase !== 'done' && (
            <M3eCard
              variant="outlined"
              className="m3-card m3-card-outlined"
              style={{ '--legado-card-padding': '12px' } as CSSProperties}
            >
              <div className="m3-card-body">
                <div className="m3-between" style={{ marginBottom: 8 }}>
                  <span className="m3-label-md">待导入文件 ({files.length})</span>
                  <span className="m3-body-xs m3-muted">合计 {formatFileSize(totalSize)}</span>
                </div>
                <div className="m3-stack" style={{ gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                  {files.map((file, idx) => {
                    const ext = normalizeLocalExt(file.name)?.toUpperCase() || 'FILE'
                    return (
                      <div key={`${file.name}:${file.size}:${idx}`} className="m3-between" style={{ gap: 8 }}>
                        <div className="m3-row m3-gap-2" style={{ minWidth: 0, flex: 1 }}>
                          <span className="m3-tag m3-tag-tonal m3-tag-secondary">
                            <span className="m3-tag-label">{ext}</span>
                          </span>
                          <span className="m3-body-sm m3-truncate">{file.name}</span>
                          <span className="m3-body-xs m3-muted" style={{ flexShrink: 0 }}>
                            {formatFileSize(file.size)}
                          </span>
                        </div>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          disabled={inputsLocked}
                          aria-label="移除文件"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented || inputsLocked) return
                            removeFileAt(idx)
                          }}
                        >
                          <Icon name="close" size={14} />
                        </M3eIconButton>
                      </div>
                    )
                  })}
                </div>
              </div>
            </M3eCard>
          )}

          {(phase === 'uploading' || phase === 'processing') && (
            <M3eCard
              variant="filled"
              className="m3-card m3-card-filled"
              style={{ '--legado-card-padding': '12px' } as CSSProperties}
            >
              <div className="m3-card-body">
                <div className="m3-stack" style={{ gap: 8 }}>
                  <div className="m3-between">
                    <span className="m3-body-sm m3-strong">
                      {phase === 'uploading'
                        ? `正在上传文件… (${uploadPercent}%)`
                        : `服务端解析入库中… (${jobStatus?.processed ?? 0}/${jobStatus?.total ?? files.length})`}
                    </span>
                  </div>
                  <M3eLinearProgressIndicator
                    variant="wavy"
                    mode="determinate"
                    value={
                      phase === 'uploading'
                        ? uploadPercent
                        : jobStatus && jobStatus.total > 0
                          ? Math.round((jobStatus.processed / jobStatus.total) * 100)
                          : undefined
                    }
                    max={100}
                    style={{ width: '100%' }}
                  />
                </div>
              </div>
            </M3eCard>
          )}

          {jobStatus && jobStatus.results.length > 0 && (
            <>
              <M3eDivider vertical={false} />
              <div className="m3-stack" style={{ gap: 8 }}>
                <div className="m3-between">
                  <span className="m3-label-md">导入结果</span>
                  <div className="m3-row m3-gap-1-5">
                    {jobStatus.imported > 0 && (
                      <span className="m3-tag m3-tag-tonal m3-tag-success">
                        <span className="m3-tag-label">新增 {jobStatus.imported}</span>
                      </span>
                    )}
                    {jobStatus.replaced > 0 && (
                      <span className="m3-tag m3-tag-tonal m3-tag-primary">
                        <span className="m3-tag-label">替换 {jobStatus.replaced}</span>
                      </span>
                    )}
                    {jobStatus.duplicated > 0 && (
                      <span className="m3-tag m3-tag-tonal m3-tag-warning">
                        <span className="m3-tag-label">重复 {jobStatus.duplicated}</span>
                      </span>
                    )}
                    {jobStatus.failed > 0 && (
                      <span className="m3-tag m3-tag-tonal m3-tag-error">
                        <span className="m3-tag-label">失败 {jobStatus.failed}</span>
                      </span>
                    )}
                  </div>
                </div>
                <div className="m3-stack" style={{ gap: 6, maxHeight: 240, overflowY: 'auto' }}>
                  {jobStatus.results.map((item, idx) => {
                    const status = item.status || (item.success ? 'imported' : 'failed')
                    const tone =
                      status === 'imported'
                        ? 'success'
                        : status === 'replaced'
                          ? 'primary'
                          : status === 'duplicate'
                            ? 'warning'
                            : 'error'
                    const label =
                      status === 'imported'
                        ? '已导入'
                        : status === 'replaced'
                          ? '已替换'
                          : status === 'duplicate'
                            ? '重复'
                            : '失败'
                    const canReplace =
                      phase === 'done' && status === 'duplicate' && Boolean(uploadedFilesRef.current[idx])
                    return (
                      <M3eCard
                        key={`${item.filename}:${idx}`}
                        variant="outlined"
                        className="m3-card m3-card-outlined"
                        style={{ '--legado-card-padding': '8px 10px' } as CSSProperties}
                      >
                        <div className="m3-card-body">
                          <div className="m3-between" style={{ gap: 8 }}>
                            <div className="m3-stack" style={{ gap: 2, minWidth: 0, flex: 1 }}>
                              <div className="m3-row m3-gap-2" style={{ minWidth: 0 }}>
                                <span
                                  className={['m3-tag', 'm3-tag-' + 'tonal', 'm3-tag-' + tone]
                                    .filter(Boolean)
                                    .join(' ')}
                                >
                                  <span className="m3-tag-label">{label}</span>
                                </span>
                                {item.fileExt && (
                                  <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                                    <span className="m3-tag-label">{item.fileExt.toUpperCase()}</span>
                                  </span>
                                )}
                                <span className="m3-body-sm m3-strong m3-truncate">
                                  {item.name || item.filename}
                                </span>
                              </div>
                              <div className="m3-body-xs m3-muted">
                                {item.success
                                  ? `${item.filename}${item.fileSize ? ` · ${formatFileSize(item.fileSize)}` : ''} · ${item.deliveryMode === 'raw_file' ? '原文件直传' : '重打包 EPUB'}`
                                  : item.error || '导入失败'}
                              </div>
                            </div>
                            {canReplace && (
                              <M3eButton
                                variant="tonal"
                                size="extra-small"
                                type="button"
                                loading={replacingIndex === idx}
                                disabled={replacingIndex !== null}
                                className="m3-btn m3-btn-xs"
                                onClick={e => {
                                  if (e.defaultPrevented || replacingIndex !== null || replacingIndex === idx)
                                    return
                                  void handleReplaceDuplicate(idx, item)
                                }}
                              >
                                <M3eLoadingIndicator slot="loading-indicator" />
                                替换并保留进度
                              </M3eButton>
                            )}
                          </div>
                        </div>
                      </M3eCard>
                    )
                  })}
                </div>
              </div>
            </>
          )}

          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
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
              disabled={busy}
              data-tone="neutral"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || busy) return
                onClose?.()
              }}
            >
              {phase === 'done' ? t('common.close', '关闭') : t('common.cancel', '取消')}
            </M3eButton>
            {phase === 'processing' && pollPaused && activeJobId ? (
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  handleResumePoll?.()
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="refresh" size={15} />}
                </span>
                重新查询任务状态
              </M3eButton>
            ) : phase !== 'done' ? (
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={busy}
                disabled={files.length === 0 || busy || phase === 'processing'}
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented || files.length === 0 || busy || phase === 'processing' || busy)
                    return
                  void handleStartUpload()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="upload" size={15} />}
                </span>
                {phase === 'uploading'
                  ? `上传中 ${uploadPercent}%`
                  : phase === 'processing'
                    ? `解析中 ${jobStatus?.processed ?? 0}/${jobStatus?.total ?? files.length}`
                    : `开始导入${files.length > 0 ? ` (${files.length})` : ''}`}
              </M3eButton>
            ) : (
              <M3eButton
                variant="tonal"
                size="small"
                type="button"
                disabled={replacingIndex !== null}
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented || replacingIndex !== null) return
                  generationRef.current += 1
                  clearPoll()
                  pollFailuresRef.current = 0
                  setPollPaused(false)
                  setActiveJobId(null)
                  setFiles([])
                  uploadedFilesRef.current = []
                  setJobStatus(null)
                  setPhase('idle')
                  setUploadPercent(0)
                  setError('')
                }}
              >
                继续导入其他文件
              </M3eButton>
            )}
          </>
        }
      </div>
    </M3eDialog>
  )
}
