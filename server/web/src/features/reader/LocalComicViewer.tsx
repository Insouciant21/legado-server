import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { M3eCallout } from '@m3e/react/callout'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eSlider, M3eSliderThumb, type M3eSliderThumbElement } from '@m3e/react/slider'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { api, ApiRequestError, type LocalComicPage } from '../../api'
import '../../icons'
import type { OpenBook } from '../../openBook'
import { computeThemeTokens } from '../../theme'
import { toast } from '../../Toast'

const DARK_COMIC_TOKENS = computeThemeTokens('dark')
const DARK_COMIC_STYLE = DARK_COMIC_TOKENS as CSSProperties

type Props = {
  openBook: OpenBook
  onClose: () => void
  onBookChange: (book: OpenBook, index: number) => void
}

type PendingComicSave = {
  idx: number
  total: number
  sourceId: string
  bookUrl: string
  localFileSha256?: string
  localParsedVersion?: string
  chapterUrl: string
  chapterTitle: string
  bookKind: string
}

export function LocalComicViewer({ openBook, onClose, onBookChange }: Props) {
  const [pages, setPages] = useState<LocalComicPage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [viewMode, setViewMode] = useState<'single' | 'scroll'>('single')
  const [currentIndex, setCurrentIndex] = useState(0)

  const mountedRef = useRef(true)
  const openBookRef = useRef(openBook)
  openBookRef.current = openBook
  const onBookChangeRef = useRef(onBookChange)
  onBookChangeRef.current = onBookChange
  const saveTimerRef = useRef<number | null>(null)
  const pendingSaveRef = useRef<PendingComicSave | null>(null)
  const versionConflictNotifiedRef = useRef(false)
  const unpersistedNotifiedRef = useRef(false)
  const pageRefs = useRef<Array<HTMLDivElement | null>>([])
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const currentIndexRef = useRef(0)
  currentIndexRef.current = currentIndex

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const extLabel = (openBook.localFileExt || 'cbz').toUpperCase()
  const downloadUrl = useMemo(
    () => api.localBookFileUrl(openBook.bookUrl, true, openBook.localFileSha256),
    [openBook.bookUrl, openBook.localFileSha256],
  )

  const flushProgress = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const pending = pendingSaveRef.current
    if (!pending || pending.total <= 0) return
    pendingSaveRef.current = null
    const ratio = pending.total > 1 ? Math.max(0, Math.min(1, pending.idx / (pending.total - 1))) : 0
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

  const scheduleProgressSave = useCallback((idx: number, total: number) => {
    if (total <= 0) return
    const book = openBookRef.current
    pendingSaveRef.current = {
      idx,
      total,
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
      flushProgress()
    }, 350)
  }, [flushProgress])

  // 目录仅在书籍标识或原文件版本变化时加载，绝不因保存进度回写而重新加载
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    void api.localComicPages(openBook.bookUrl, openBook.localFileSha256)
      .then(resp => {
        if (cancelled) return
        setPages(resp.pages)
        const total = resp.pages.length
        const ratio = openBookRef.current.progress?.scrollPosition ?? 0
        const startIdx = total > 1 ? Math.max(0, Math.min(total - 1, Math.round(ratio * (total - 1)))) : 0
        setCurrentIndex(startIdx)
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : '加载本地漫画失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      flushProgress()
    }
  }, [openBook.bookUrl, openBook.localFileSha256, flushProgress])

  useEffect(() => {
    const handleHide = () => flushProgress()
    window.addEventListener('pagehide', handleHide)
    document.addEventListener('visibilitychange', handleHide)
    return () => {
      window.removeEventListener('pagehide', handleHide)
      document.removeEventListener('visibilitychange', handleHide)
    }
  }, [flushProgress])

  // 下拉模式：用 IntersectionObserver 持续跟踪当前可视页并保存进度，切入下拉模式时滚动到当前页
  useEffect(() => {
    if (viewMode !== 'scroll' || pages.length === 0) return
    const targetEl = pageRefs.current[currentIndexRef.current]
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'auto', block: 'start' })
    }
    const root = scrollContainerRef.current
    if (!root || typeof IntersectionObserver === 'undefined') return
    const ratios = new Map<number, number>()
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.pageIndex)
          if (Number.isFinite(idx)) {
            if (entry.isIntersecting) ratios.set(idx, entry.intersectionRatio)
            else ratios.delete(idx)
          }
        }
        let bestIdx = -1
        let bestRatio = -1
        for (const [idx, r] of ratios.entries()) {
          if (r > bestRatio || (r === bestRatio && idx > bestIdx)) {
            bestRatio = r
            bestIdx = idx
          }
        }
        if (bestIdx >= 0 && bestIdx !== currentIndexRef.current) {
          setCurrentIndex(bestIdx)
          scheduleProgressSave(bestIdx, pages.length)
        }
      },
      { root, threshold: [0.1, 0.35, 0.65] },
    )
    for (let i = 0; i < pages.length; i++) {
      const el = pageRefs.current[i]
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [viewMode, pages.length, scheduleProgressSave])

  const goToIndex = useCallback((nextIdx: number) => {
    if (pages.length === 0) return
    const clamped = Math.max(0, Math.min(pages.length - 1, nextIdx))
    setCurrentIndex(clamped)
    scheduleProgressSave(clamped, pages.length)
    if (viewMode === 'scroll') {
      pageRefs.current[clamped]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [pages.length, scheduleProgressSave, viewMode])

  useEffect(() => {
    if (viewMode !== 'single') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault()
        goToIndex(currentIndex + 1)
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        goToIndex(currentIndex - 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [currentIndex, goToIndex, viewMode])

  const handleClose = () => {
    flushProgress()
    onClose()
  }

  const currentPage = pages[currentIndex]

  return (
    <div
      style={{
        ...DARK_COMIC_STYLE,
        display: 'flex',
        flexDirection: 'column',
        height: '100dvh',
        background: 'var(--md-sys-color-surface)',
        color: 'var(--md-sys-color-on-surface)',
        colorScheme: 'dark',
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
          <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">{extLabel}</M3eBadge>
        </div>

        <div className="m3-row m3-gap-2" style={{ flexShrink: 0 }}>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented) return
              setViewMode(m => (m === 'single' ? 'scroll' : 'single'))
            }}
          >
            {viewMode === 'single' ? '切换下拉模式' : '切换翻页模式'}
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
              a.download = `${openBook.details.name}.${openBook.localFileExt || 'cbz'}`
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

      <main
        ref={scrollContainerRef}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >
        {loading ? (
          <div className="m3-row m3-gap-2" style={{ margin: 'auto' }}>
            <M3eLoadingIndicator
              variant="uncontained"
              aria-label="Loading"
              className="m3-loading-indicator"
              style={
                {
                  '--m3e-loading-indicator-active-indicator-size': '22px',
                  '--m3e-loading-indicator-container-size': '22px',
                  width: '22px',
                  height: '22px',
                  flexShrink: 0,
                } as CSSProperties
              }
            />
            <span>正在加载漫画页面…</span>
          </div>
        ) : error ? (
          <div style={{ margin: 'auto', maxWidth: 420, padding: 16 }}>
            <M3eCallout variant="error" role="alert">
              {error}
            </M3eCallout>
          </div>
        ) : pages.length === 0 ? (
          <div style={{ margin: 'auto', opacity: 0.7 }}>未在漫画归档中找到图片</div>
        ) : viewMode === 'single' ? (
          <div
            style={{
              width: '100%',
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 12,
              cursor: 'pointer',
              userSelect: 'none',
            }}
            onClick={e => {
              const rect = e.currentTarget.getBoundingClientRect()
              if (e.clientX - rect.left < rect.width * 0.35) goToIndex(currentIndex - 1)
              else goToIndex(currentIndex + 1)
            }}
          >
            {currentPage && (
              <img
                src={currentPage.url}
                alt={currentPage.name}
                style={{
                  maxWidth: '100%',
                  maxHeight: 'calc(100dvh - 120px)',
                  objectFit: 'contain',
                  display: 'block',
                }}
              />
            )}
          </div>
        ) : (
          <div style={{ width: '100%', maxWidth: 920, padding: '8px 0' }}>
            {pages.map((p, idx) => (
              <div
                key={p.index}
                data-page-index={idx}
                ref={el => {
                  pageRefs.current[idx] = el
                }}
                onClick={() => {
                  setCurrentIndex(idx)
                  scheduleProgressSave(idx, pages.length)
                }}
                style={{ marginBottom: 4, textAlign: 'center' }}
              >
                <img
                  src={p.url}
                  alt={p.name}
                  loading="lazy"
                  style={{ width: '100%', height: 'auto', display: 'block', margin: '0 auto' }}
                />
              </div>
            ))}
          </div>
        )}
      </main>

      {pages.length > 0 && (
        <footer
          className="m3-between"
          style={{
            padding: '8px 14px',
            gap: 12,
            borderTop: '1px solid var(--md-sys-color-outline-variant)',
            background: 'var(--md-sys-color-surface-container)',
            flexShrink: 0,
          }}
        >
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={currentIndex <= 0}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || currentIndex <= 0) return
              goToIndex(currentIndex - 1)
            }}
          >
            上一页
          </M3eButton>
          <div className="m3-row m3-gap-2" style={{ flex: 1, maxWidth: 420 }}>
            <M3eSlider min={0} max={Math.max(1, pages.length - 1)} step={1} disabled={pages.length < 2} style={{ flex: 1 }}>
              <M3eSliderThumb
                value={currentIndex}
                aria-label="漫画页码"
                onInput={event => goToIndex((event.currentTarget as M3eSliderThumbElement).value ?? 0)}
              />
            </M3eSlider>
            <span className="m3-body-xs" style={{ minWidth: 72, textAlign: 'right' }}>
              {currentIndex + 1} / {pages.length}
            </span>
          </div>
          <M3eButton
            variant="outlined"
            size="extra-small"
            type="button"
            disabled={currentIndex >= pages.length - 1}
            data-tone="neutral"
            className="m3-btn m3-btn-xs"
            onClick={e => {
              if (e.defaultPrevented || currentIndex >= pages.length - 1) return
              goToIndex(currentIndex + 1)
            }}
          >
            下一页
          </M3eButton>
        </footer>
      )}
    </div>
  )
}
