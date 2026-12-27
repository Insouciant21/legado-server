import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiRequestError } from '../../api'
import { Icon } from '../../icons'
import type { OpenBook } from '../../openBook'
import { toast } from '../../Toast'
import { M3Button, M3IconButton, M3Tag } from '../../ui/m3'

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
    <div style={{ display: 'flex', flexDirection: 'column', height: '100dvh', background: 'var(--mtrl-sys-color-surface)' }}>
      <header
        className="m3-between m3-wrap"
        style={{
          padding: '8px 14px',
          gap: 10,
          borderBottom: '1px solid var(--mtrl-sys-color-outline-variant)',
          background: 'var(--mtrl-sys-color-surface-container)',
          flexShrink: 0,
        }}
      >
        <div className="m3-row m3-gap-2" style={{ minWidth: 0, flex: 1 }}>
          <M3IconButton size="sm" onClick={handleClose} aria-label="返回书架">
            <Icon name="arrowLeft" size={18} />
          </M3IconButton>
          <span className="m3-title-sm m3-truncate">{openBook.details.name}</span>
          <M3Tag tone="primary">PDF</M3Tag>
          <span className="m3-body-xs m3-muted" style={{ whiteSpace: 'nowrap' }}>
            {totalPages !== null ? '通过页码控件翻页同步进度' : '总页数未知，仅支持按页码跳转'}
          </span>
        </div>

        <div className="m3-row m3-gap-2" style={{ flexShrink: 0 }}>
          <M3IconButton
            size="sm"
            disabled={page <= 1}
            onClick={() => persistPage(page - 1)}
            aria-label="上一页"
          >
            <Icon name="arrowLeft" size={16} />
          </M3IconButton>
          <form
            onSubmit={e => {
              e.preventDefault()
              const parsed = Number.parseInt(pageInput, 10)
              if (Number.isFinite(parsed)) persistPage(parsed)
            }}
            className="m3-row m3-gap-1"
          >
            <input
              type="number"
              min={1}
              max={totalPages ?? undefined}
              value={pageInput}
              onChange={e => setPageInput(e.target.value)}
              onBlur={() => {
                const parsed = Number.parseInt(pageInput, 10)
                if (Number.isFinite(parsed)) persistPage(parsed)
                else setPageInput(String(page))
              }}
              style={{
                width: 60,
                padding: '4px 6px',
                borderRadius: 6,
                border: '1px solid var(--mtrl-sys-color-outline)',
                background: 'var(--mtrl-sys-color-surface)',
                color: 'var(--mtrl-sys-color-on-surface)',
                textAlign: 'center',
                fontSize: 13,
              }}
            />
            <span className="m3-body-xs m3-muted">{totalPages !== null ? `/ ${totalPages} 页` : '页'}</span>
          </form>
          <M3IconButton
            size="sm"
            disabled={totalPages !== null && page >= totalPages}
            onClick={() => persistPage(page + 1)}
            aria-label="下一页"
          >
            <Icon name="arrowRight" size={16} />
          </M3IconButton>
          <M3Button
            size="xs"
            variant="outlined"
            tone="neutral"
            icon={<Icon name="externalLink" size={14} />}
            onClick={() => window.open(iframeSrc, '_blank', 'noopener,noreferrer')}
          >
            新窗口
          </M3Button>
          <M3Button
            size="xs"
            variant="tonal"
            icon={<Icon name="download" size={14} />}
            onClick={() => {
              const a = document.createElement('a')
              a.href = downloadUrl
              a.download = `${openBook.details.name}.pdf`
              a.click()
            }}
          >
            下载原文件
          </M3Button>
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
