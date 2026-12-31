import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eNumberField, type M3eNumberFieldElement } from '@m3e/react/number-field'
import { api, ApiRequestError } from '../../api'
import '../../icons'
import type { OpenBook } from '../../openBook'
import { toast } from '../../Toast'

type Props = {
  openBook: OpenBook
  onClose: () => void
  onBookChange: (book: OpenBook, index: number) => void
}

type PendingPdfSave = {
  page: number
  totalPages: number
  sourceId: string
  bookUrl: string
  localFileSha256?: string
  localParsedVersion?: string
  chapterUrl: string
  chapterTitle: string
  bookKind: string
}

function resolveTotalPages(openBook: OpenBook): number | null {
  if (typeof openBook.localPageCount === 'number' && openBook.localPageCount > 0) {
    return openBook.localPageCount
  }
  const firstTitle = openBook.chapters[0]?.title || ''
  const match = /共\s*(\d+)\s*页/.exec(firstTitle)
  if (match) {
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

export function LocalPdfViewer({ openBook, onClose, onBookChange }: Props) {
  const totalPages = useMemo(() => resolveTotalPages(openBook), [openBook])
  const initialPage = useMemo(() => {
    const ratio = openBook.progress?.scrollPosition ?? 0
    if (totalPages === null || totalPages <= 1) return 1
    return Math.max(1, Math.min(totalPages, Math.round(ratio * (totalPages - 1)) + 1))
  }, [openBook.bookUrl, openBook.localFileSha256, totalPages])

  const [page, setPage] = useState(initialPage)
  const [pageInput, setPageInput] = useState(String(initialPage))
  const mountedRef = useRef(true)
  const openBookRef = useRef(openBook)
  openBookRef.current = openBook
  const onBookChangeRef = useRef(onBookChange)
  onBookChangeRef.current = onBookChange
  const saveTimerRef = useRef<number | null>(null)
  const pendingPageRef = useRef<PendingPdfSave | null>(null)
  const versionConflictNotifiedRef = useRef(false)
  const unpersistedNotifiedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fileUrl = useMemo(
    () => api.localBookFileUrl(openBook.bookUrl, false, openBook.localFileSha256),
    [openBook.bookUrl, openBook.localFileSha256],
  )
  const downloadUrl = useMemo(
    () => api.localBookFileUrl(openBook.bookUrl, true, openBook.localFileSha256),
    [openBook.bookUrl, openBook.localFileSha256],
  )
  const iframeSrc = `${fileUrl}#page=${page}`

  const flushPage = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const pending = pendingPageRef.current
    if (!pending || pending.totalPages <= 0) return
    pendingPageRef.current = null
    const ratio = pending.totalPages > 1
      ? Math.max(0, Math.min(1, (pending.page - 1) / (pending.totalPages - 1)))
      : 0
    void api.saveProgress(
      pending.sourceId,
      pending.bookUrl,
      pending.chapterUrl,
      0,
      ratio,
      pending.chapterTitle,
      undefined,
      pending.bookKind,
      pending.localFileSha256,
      pending.localParsedVersion,
    ).then(saved => {
      if (saved?.unpersisted && !unpersistedNotifiedRef.current) {
        unpersistedNotifiedRef.current = true
        toast.warning('当前网络不可用且浏览器本地存储空间不足，本次阅读进度未能保存')
      }
      if (
        mountedRef.current &&
        openBookRef.current.bookUrl === pending.bookUrl &&
        openBookRef.current.details.sourceId === pending.sourceId &&
        openBookRef.current.localFileSha256 === pending.localFileSha256 &&
        openBookRef.current.localParsedVersion === pending.localParsedVersion
      ) {
        onBookChangeRef.current({ ...openBookRef.current, progress: saved }, 0)
      }
    }).catch(err => {
      if (err instanceof ApiRequestError && err.status === 409 && !versionConflictNotifiedRef.current) {
        versionConflictNotifiedRef.current = true
        toast.warning(err.message || '本地书籍已更新，当前阅读进度未能保存，请返回书架重新打开')
      }
    })
  }, [])

  const persistPage = (nextPage: number) => {
    const safeMin = Math.max(1, nextPage)
    const clamped = totalPages !== null ? Math.min(totalPages, safeMin) : safeMin
    setPage(clamped)
    setPageInput(String(clamped))
    if (totalPages === null) return
    const book = openBookRef.current
    pendingPageRef.current = {
      page: clamped,
      totalPages,
      sourceId: book.details.sourceId,
      bookUrl: book.bookUrl,
      localFileSha256: book.localFileSha256,
      localParsedVersion: book.localParsedVersion,
      chapterUrl: book.chapters[0]?.url || `${book.bookUrl}/chapter_1`,
      chapterTitle: book.chapters[0]?.title || book.details.name,
      bookKind: book.bookKind || 'local',
    }
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      flushPage()
    }, 300)
  }

  useEffect(() => {
    setPage(initialPage)
    setPageInput(String(initialPage))
    return () => {
      flushPage()
    }
  }, [openBook.bookUrl, openBook.localFileSha256, initialPage, flushPage])

  useEffect(() => {
    const handleHide = () => flushPage()
    window.addEventListener('pagehide', handleHide)
    document.addEventListener('visibilitychange', handleHide)
    return () => {
      window.removeEventListener('pagehide', handleHide)
      document.removeEventListener('visibilitychange', handleHide)
      flushPage()
    }
  }, [flushPage])

  const handleClose = () => {
    flushPage()
    onClose()
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100dvh',
        background: 'var(--md-sys-color-surface)',
      }}
    >
      <header
        className="m3-between m3-wrap"
        style={{
          padding: '8px 14px',
          gap: 10,
          borderBottom: '1px solid var(--md-sys-color-outline-variant)',
          background: 'var(--md-sys-color-surface-container)',
          flexShrink: 0,
        }}
      >
        <div className="m3-row m3-gap-2" style={{ minWidth: 0, flex: 1 }}>
          <M3eIconButton
            variant="standard"
            size="extra-small"
            aria-label="返回书架"
            className="m3-icon-btn m3-icon-btn-sm"
            onClick={e => {
              if (e.defaultPrevented) return
              handleClose?.()
            }}
          >
            <M3eIcon variant="rounded" name="arrow_back" />
          </M3eIconButton>
          <span className="m3-title-sm m3-truncate">{openBook.details.name}</span>
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">PDF</M3eBadge>
          <span className="m3-body-xs m3-muted" style={{ whiteSpace: 'nowrap' }}>
            {totalPages !== null ? '通过页码控件翻页同步进度' : '总页数未知，仅支持按页码跳转'}
          </span>
        </div>

        <div className="m3-row m3-gap-2" style={{ flexShrink: 0 }}>
          <M3eIconButton
            variant="standard"
            size="extra-small"
            disabled={page <= 1}
            aria-label="上一页"
            className="m3-icon-btn m3-icon-btn-sm"
            onClick={e => {
              if (e.defaultPrevented || page <= 1) return
              persistPage(page - 1)
            }}
          >
            <M3eIcon variant="rounded" name="arrow_back" />
          </M3eIconButton>
          <form
            onSubmit={e => {
              e.preventDefault()
              const parsed = Number.parseInt(pageInput, 10)
              if (Number.isFinite(parsed)) persistPage(parsed)
            }}
            className="m3-row m3-gap-1"
          >
            <M3eNumberField
              label="页码"
              hideLabel
              min={1}
              max={totalPages ?? undefined}
              value={pageInput === '' ? null : Number(pageInput)}
              onInput={event => {
                const next = (event.currentTarget as M3eNumberFieldElement).value
                setPageInput(next === null ? '' : String(next))
              }}
              onBlur={() => {
                const parsed = Number.parseInt(pageInput, 10)
                if (Number.isFinite(parsed)) persistPage(parsed)
                else setPageInput(String(page))
              }}
              className="m3-pdf-page-number"
            />
            <span className="m3-body-xs m3-muted">{totalPages !== null ? `/ ${totalPages} 页` : '页'}</span>
          </form>
          <M3eIconButton
            variant="standard"
            size="extra-small"
            disabled={totalPages !== null && page >= totalPages}
            aria-label="下一页"
            className="m3-icon-btn m3-icon-btn-sm"
            onClick={e => {
              if (e.defaultPrevented || (totalPages !== null && page >= totalPages)) return
              persistPage(page + 1)
            }}
          >
            <M3eIcon variant="rounded" name="arrow_forward" />
          </M3eIconButton>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              window.open(iframeSrc, '_blank', 'noopener,noreferrer')
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="open_in_new" />}
            </span>
            新窗口
          </M3eButton>
          <M3eButton
            variant="tonal"
            size="extra-small"
            type="button"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              const a = document.createElement('a')
              a.href = downloadUrl
              a.download = `${openBook.details.name}.pdf`
              a.click()
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<M3eIcon variant="rounded" name="download" />}
            </span>
            下载原文件
          </M3eButton>
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <iframe
          key={iframeSrc}
          src={iframeSrc}
          title={openBook.details.name}
          style={{ width: '100%', height: '100%', border: 'none', display: 'block', background: '#525659' }}
        />
      </div>
    </div>
  )
}
