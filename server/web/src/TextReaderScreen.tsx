import { useEffect, useLayoutEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eIcon } from '@m3e/react/icon'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { useTranslation } from 'react-i18next'
import { api, ApiRequestError, BookRequestContext, SourceLoginBookRefresh, SourceLoginContext, SourceSummary } from './api'
import { APP_THEMES } from './AppHeader'
import { Icon } from './icons'
import { isLocalBook } from './localBook'
import { applySourceLoginBookRefresh, sourceLoginContext, type OpenBook } from './openBook'
import { clearReaderSessionIfMatches, READER_SESSION_STORAGE_KEY, type ReaderTheme } from './readerSettings'
import { sanitizeImageUrl } from './sourceImport'
import { SourceLoginModal } from './SourceLoginModal'
import { toast } from './Toast'

type Props = {
  openBook: OpenBook
  startIndex: number
  onClose: () => void
  onBookChange: (book: OpenBook, index: number) => void
  onThemeChange?: (theme: ReaderTheme) => void
  source?: SourceSummary
  theme: ReaderTheme
}

type ContentLine =
  | { type: 'text'; value: string }
  | { type: 'image'; src: string; alt: string }

const BLOCK_TAGS = 'address|article|aside|blockquote|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul'

function decodeHtmlText(value: string): string {
  const textarea = document.createElement('textarea')
  textarea.innerHTML = value
  return textarea.value
}

function imageAttribute(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return decodeHtmlText(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
}

function illustrationProxyUrl(
  upstreamUrl: string,
  sourceId: string,
  chapterUrl: string,
  bookUrl: string,
  chapterIndex: number,
): string {
  const params = new URLSearchParams({
    sourceId,
    chapterUrl,
    bookUrl,
    chapterIndex: String(chapterIndex),
    url: upstreamUrl,
  })
  return `/api/books/images/illustration?${params.toString()}`
}

function contentLines(
  raw: string,
  sourceId: string,
  chapterUrl: string,
  bookUrl: string,
  chapterIndex: number,
): ContentLine[] {
  const result: ContentLine[] = []
  const addText = (value: string) => {
    const text = decodeHtmlText(value.replace(/<[^>]+>/g, '')).replace(/\u00a0/g, ' ').trim()
    if (text) result.push({ type: 'text', value: text })
  }
  const chapterBase = /^https?:\/\//i.test(chapterUrl)
    ? chapterUrl
    : (typeof location === 'undefined' ? '' : location.href)
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(new RegExp(`</?(?:${BLOCK_TAGS})(?:\\s[^>]*)?>`, 'gi'), '\n')
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let cursor = 0
    for (const match of trimmed.matchAll(/<img\b[^>]*>/gi)) {
      const start = match.index ?? 0
      addText(trimmed.slice(cursor, start))
      const tag = match[0]
      const source = imageAttribute(tag, 'src')
      const alt = imageAttribute(tag, 'alt') || '插图'
      let upstream: string | null = null
      try {
        upstream = sanitizeImageUrl(chapterBase ? new URL(source, chapterBase).href : source)
      } catch {
        upstream = null
      }
      if (upstream) {
        result.push({
          type: 'image',
          src: illustrationProxyUrl(upstream, sourceId, chapterUrl, bookUrl, chapterIndex),
          alt,
        })
      } else {
        addText(alt)
      }
      cursor = start + tag.length
    }
    addText(trimmed.slice(cursor))
  }
  return result
}

function chapterLogicalIndex(targetChapter: { index?: number } | undefined, arrayIndex: number): number {
  return typeof targetChapter?.index === 'number' && Number.isFinite(targetChapter.index)
    ? targetChapter.index
    : arrayIndex
}

export function TextReaderScreen({ openBook, startIndex, onClose, onBookChange, onThemeChange, source, theme }: Props) {
  const { t } = useTranslation()
  const progressUrl = openBook.progress?.chapterUrl
  const exactUrlStart = progressUrl
    ? openBook.chapters.findIndex(item => item.index === startIndex && item.url === progressUrl)
    : -1
  const matchedStart = exactUrlStart >= 0 ? exactUrlStart : openBook.chapters.findIndex(item => item.index === startIndex)
  const initial = matchedStart >= 0
    ? matchedStart
    : Math.min(Math.max(startIndex, 0), Math.max(openBook.chapters.length - 1, 0))
  const initialLogicalIndex = chapterLogicalIndex(openBook.chapters[initial], initial)
  const [index, setIndex] = useState(initial)
  const [content, setContent] = useState('')
  const [title, setTitle] = useState(openBook.chapters[initial]?.title || openBook.details.name)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [tocOpen, setTocOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const scrollRef = useRef<HTMLElement>(null)
  const userScrolledRef = useRef(false)
  const refreshedChapter = useRef<{ url: string; content: NonNullable<SourceLoginBookRefresh['content']> } | null>(null)
  const scrollSaveTimer = useRef<number | null>(null)
  const versionConflictNotifiedRef = useRef(false)
  const unpersistedNotifiedRef = useRef(false)
  const sessionInvalidRef = useRef(false)
  const holdProgressRef = useRef(Boolean(openBook.holdProgressOnOpen))
  useEffect(() => {
    versionConflictNotifiedRef.current = false
    unpersistedNotifiedRef.current = false
    sessionInvalidRef.current = false
    holdProgressRef.current = Boolean(openBook.holdProgressOnOpen)
  }, [openBook.bookUrl, openBook.localFileSha256, openBook.localParsedVersion])
  const restorePosition = useRef<number | null>(
    openBook.progress?.chapterIndex === initialLogicalIndex
      ? Math.min(Math.max(openBook.progress.scrollPosition, 0), 1)
      : 0,
  )
  const chapter = openBook.chapters[index]
  const canLogin = !isLocalBook({ sourceId: openBook.details.sourceId, bookUrl: openBook.bookUrl }) && source?.hasLogin !== false
  const context = useMemo<BookRequestContext>(() => ({
    name: openBook.details.name,
    author: openBook.details.author,
    tocUrl: openBook.details.tocUrl,
    bookKind: openBook.bookKind || openBook.details.bookKind,
    variables: openBook.details.variables,
    expectedLocalFileSha256: openBook.localFileSha256,
    expectedLocalParsedVersion: openBook.localParsedVersion,
  }), [openBook])

  useEffect(() => {
    if (!chapter) return
    if (chapter.isVolume) {
      setContent('')
      setTitle(chapter.title)
      setError('')
      setLoading(false)
      return
    }
    const kind = openBook.bookKind || openBook.details.bookKind
    if (kind === 'comic' || kind === 'audio') {
      setContent('')
      setTitle(chapter.title)
      setError('当前前端只支持文字书正文；漫画与有声内容保留在后端 API。')
      setLoading(false)
      return
    }
    const fresh = refreshedChapter.current
    refreshedChapter.current = null
    if (fresh?.url === chapter.url) {
      setContent(fresh.content.content)
      setTitle(fresh.content.title || chapter.title)
      setError('')
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setContent('')
    setTitle(chapter.title)
    scrollRef.current?.scrollTo({ top: 0 })
    void api.content(openBook.details.sourceId, chapter.url, openBook.bookUrl, controller.signal, context, chapter.index, true)
      .then(result => {
        if (controller.signal.aborted) return
        setContent(result.content)
        if (result.title) setTitle(result.title)
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '正文加载失败')
          if (err instanceof ApiRequestError && err.status === 409) {
            sessionInvalidRef.current = true
            clearReaderSessionIfMatches(sessionStorage, READER_SESSION_STORAGE_KEY, {
              sourceId: openBook.details.sourceId,
              bookUrl: openBook.bookUrl,
              localFileSha256: openBook.localFileSha256,
              localParsedVersion: openBook.localParsedVersion,
            })
          }
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [chapter, context, openBook.bookUrl, openBook.bookKind, openBook.details.sourceId])

  const scrollPosition = (targetChapter = chapter, targetIndex = index) => {
    const element = scrollRef.current
    const maxScroll = element ? Math.max(0, element.scrollHeight - element.clientHeight) : 0
    if (maxScroll > 0) {
      return Math.min(1, Math.max(0, (element?.scrollTop ?? 0) / maxScroll))
    }
    if (!userScrolledRef.current) {
      const logicalIndex = chapterLogicalIndex(targetChapter, targetIndex)
      if (restorePosition.current !== null && targetIndex === index) {
        return Math.min(1, Math.max(0, restorePosition.current))
      }
      if (openBook.progress?.chapterIndex === logicalIndex) {
        return Math.min(1, Math.max(0, openBook.progress.scrollPosition))
      }
    }
    return 0
  }

  const persistPosition = (targetIndex = index, targetChapter = chapter, targetTitle = title) => {
    if (!targetChapter || targetChapter.isVolume || sessionInvalidRef.current || holdProgressRef.current) return
    const logicalIndex = chapterLogicalIndex(targetChapter, targetIndex)
    const position = scrollPosition(targetChapter, targetIndex)
    try {
      const raw = sessionStorage.getItem(READER_SESSION_STORAGE_KEY)
      const parsed = raw ? JSON.parse(raw) : null
      if (
        parsed?.book &&
        parsed.book.details?.sourceId === openBook.details.sourceId &&
        parsed.book.bookUrl === openBook.bookUrl &&
        (parsed.book.localFileSha256 || undefined) === (openBook.localFileSha256 || undefined) &&
        (parsed.book.localParsedVersion || undefined) === (openBook.localParsedVersion || undefined)
      ) {
        sessionStorage.setItem(READER_SESSION_STORAGE_KEY, JSON.stringify({
          ...parsed,
          index: logicalIndex,
          positionSynced: true,
          book: {
            ...parsed.book,
            progress: {
              ...parsed.book.progress,
              sourceId: openBook.details.sourceId,
              bookUrl: openBook.bookUrl,
              chapterUrl: targetChapter.url,
              chapterIndex: logicalIndex,
              scrollPosition: position,
              bookKind: openBook.bookKind || openBook.details.bookKind,
              updatedAt: Date.now(),
            },
          },
        }))
      }
    } catch {
      // Session persistence must never block server progress saving.
    }
    void api.saveProgress(
      openBook.details.sourceId,
      openBook.bookUrl,
      targetChapter.url,
      logicalIndex,
      position,
      targetTitle || targetChapter.title,
      undefined,
      openBook.bookKind || openBook.details.bookKind,
      openBook.localFileSha256,
      openBook.localParsedVersion,
    ).then(saved => {
      if (saved?.unpersisted && !unpersistedNotifiedRef.current) {
        unpersistedNotifiedRef.current = true
        toast.warning('当前网络不可用且浏览器本地存储空间不足，本次阅读进度未能保存')
      }
    }).catch(err => {
      if (err instanceof ApiRequestError && err.status === 409) {
        sessionInvalidRef.current = true
        clearReaderSessionIfMatches(sessionStorage, READER_SESSION_STORAGE_KEY, {
          sourceId: openBook.details.sourceId,
          bookUrl: openBook.bookUrl,
          localFileSha256: openBook.localFileSha256,
          localParsedVersion: openBook.localParsedVersion,
        })
        if (!versionConflictNotifiedRef.current) {
          versionConflictNotifiedRef.current = true
          toast.warning(err.message || '本地书籍已更新，当前阅读进度未能保存，请返回书架重新打开')
        }
      }
    })
  }

  useLayoutEffect(() => {
    if (loading || !content || !scrollRef.current) return
    const element = scrollRef.current
    const ratio = restorePosition.current ?? 0
    restorePosition.current = null
    element.scrollTo({ top: Math.max(0, element.scrollHeight - element.clientHeight) * ratio })
  }, [content, index, loading])

  useEffect(() => () => {
    if (scrollSaveTimer.current !== null) window.clearTimeout(scrollSaveTimer.current)
  }, [])

  const closeReader = () => {
    if (scrollSaveTimer.current !== null) {
      window.clearTimeout(scrollSaveTimer.current)
      scrollSaveTimer.current = null
    }
    persistPosition()
    onClose()
  }

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || loginOpen || tocOpen || event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest('m3e-dialog, dialog, [role="dialog"]')) return
      closeReader()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose, tocOpen, loginOpen, index, title, chapter])

  const applyLoginRefresh = (refresh: SourceLoginBookRefresh, request: SourceLoginContext) => {
    if (!refresh.content && !refresh.details && !refresh.chapters && !refresh.variables) return
    const book = applySourceLoginBookRefresh(openBook, refresh)
    const matchingIndex = book.chapters.findIndex(item => item.url === chapter?.url)
    const nextIndex = matchingIndex >= 0 ? matchingIndex : Math.min(index, Math.max(0, book.chapters.length - 1))
    const nextChapter = book.chapters[nextIndex]
    const position = matchingIndex >= 0 ? (restorePosition.current ?? scrollPosition()) : 0
    restorePosition.current = position
    if (nextChapter) {
      const fresh = request.chapter?.url === nextChapter.url ? refresh.content : undefined
      const retained = matchingIndex >= 0 && content ? { title, content } : undefined
      const chapterContent = fresh ?? retained
      if (chapterContent) refreshedChapter.current = { url: nextChapter.url, content: chapterContent }
    }
    if (scrollSaveTimer.current !== null) {
      window.clearTimeout(scrollSaveTimer.current)
      scrollSaveTimer.current = null
    }
    setIndex(nextIndex)
    const nextLogicalIndex = chapterLogicalIndex(nextChapter, nextIndex)
    onBookChange(nextChapter ? {
      ...book,
      progress: {
        ...book.progress,
        sourceId: book.details.sourceId,
        bookUrl: book.bookUrl,
        chapterUrl: nextChapter.url,
        chapterIndex: nextLogicalIndex,
        scrollPosition: position,
        updatedAt: Date.now(),
      },
    } : book, nextLogicalIndex)
  }

  const selectChapter = (next: number) => {
    if (next === index) { setTocOpen(false); return }
    holdProgressRef.current = false
    if (scrollSaveTimer.current !== null) {
      window.clearTimeout(scrollSaveTimer.current)
      scrollSaveTimer.current = null
    }
    persistPosition()
    const nextLogicalIndex = chapterLogicalIndex(openBook.chapters[next], next)
    userScrolledRef.current = false
    restorePosition.current = openBook.progress?.chapterIndex === nextLogicalIndex
      ? Math.min(Math.max(openBook.progress.scrollPosition, 0), 1)
      : 0
    setContent('')
    setError('')
    setLoading(true)
    setIndex(next)
  }

  const move = (delta: number) => {
    let next = index + delta
    while (next >= 0 && next < openBook.chapters.length && openBook.chapters[next].isVolume) next += delta
    if (next >= 0 && next < openBook.chapters.length) selectChapter(next)
  }

  const handleScroll = () => {
    userScrolledRef.current = true
    holdProgressRef.current = false
    if (scrollSaveTimer.current !== null) return
    scrollSaveTimer.current = window.setTimeout(() => {
      scrollSaveTimer.current = null
      persistPosition()
    }, 700)
  }

  useEffect(() => {
    if (loading || !content || !chapter || chapter.isVolume) return
    persistPosition(index, chapter, title)
  }, [content, index, loading, title])

  const currentLogicalIndex = chapterLogicalIndex(chapter, index)
  const lines = contentLines(content, openBook.details.sourceId, chapter?.url || '', openBook.bookUrl, currentLogicalIndex)
  const progressPct = openBook.chapters.length > 0 ? Math.round(((index + 1) / openBook.chapters.length) * 100) : 0

  return (
    <main
      className={`legado-reader-shell theme-${theme}`}
      ref={scrollRef}
      onScroll={handleScroll}
      style={{ height: '100dvh', overflowY: 'auto' }}
    >
      <header className="legado-reader-header">
        <div className="m3-between" style={{ maxWidth: 960, margin: '0 auto' }}>
          <M3eIconButton
            variant="standard"
            size="small"
            title="返回"
            aria-label="返回"
            className="m3-icon-btn"
            onClick={e => {
              if (e.defaultPrevented) return
              closeReader?.()
            }}
          >
            <Icon name="arrowLeft" size={19} />
          </M3eIconButton>
          <div className="m3-stack" style={{ flex: 1, alignItems: 'center', gap: 1 }}>
            <span className="m3-title-sm m3-truncate" style={{ maxWidth: '100%' }}>
              {openBook.details.name}
            </span>
            <span className="m3-body-xs m3-muted m3-truncate" style={{ maxWidth: '100%' }}>
              {title}
            </span>
          </div>
          <div className="m3-row m3-gap-0-5">
            {onThemeChange && (
              <span className="m3-dropdown-root" style={{ display: 'inline-flex', position: 'relative' }}>
                <span
                  className="m3-dropdown-trigger"
                  style={{ display: 'inline-flex' }}
                  onClick={e => {
                    if (e.defaultPrevented) return
                    const t = e.currentTarget as HTMLElement | null
                    if (!t) return
                    const root = t.parentElement as HTMLElement
                    const menu = root.querySelector(':scope > m3e-menu') as
                      (HTMLElement & { toggle?: (t: HTMLElement) => Promise<void> }) | null
                    if (menu && menu.toggle) void menu.toggle(t)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                      const t = e.currentTarget as HTMLElement | null
                      if (!t) return
                      const menu = (t.parentElement as HTMLElement).querySelector(':scope > m3e-menu') as
                        (HTMLElement & { isOpen?: boolean; show?: (t: HTMLElement) => Promise<void> }) | null
                      if (menu && !menu.isOpen && menu.show) {
                        e.preventDefault()
                        void menu.show(t)
                      }
                    }
                  }}
                >
                  {
                    <M3eIconButton
                      variant="standard"
                      size="small"
                      title="主题"
                      aria-label="切换主题"
                      className="m3-icon-btn"
                    >
                      <Icon name="sliders" size={18} />
                    </M3eIconButton>
                  }
                </span>
                <M3eMenu positionX="before" positionY="below">
                  {(
                    APP_THEMES.map(item => ({
                      key: item.id,
                      label: `${t(item.key, item.name)}${theme === item.id ? ' ✓' : ''}`,
                      icon: <Icon name={item.icon} size={16} />,
                      onClick: () => onThemeChange(item.id),
                    })) as Array<{
                      key: string
                      label: string
                      icon?: ReactNode
                      danger?: boolean
                      disabled?: boolean
                      dividerBefore?: boolean
                      onClick: () => void
                    }>
                  ).map(item => (
                    <Fragment key={item.key}>
                      {item.dividerBefore ? <M3eMenuGap /> : null}
                      <M3eMenuItem
                        disabled={item.disabled}
                        className={item.danger ? 'm3-menu-item-danger' : undefined}
                        onClick={() => {
                          if (!item.disabled) item.onClick()
                        }}
                      >
                        {item.icon ? (
                          <span slot="icon" className="m3-menu-item-icon">
                            {item.icon}
                          </span>
                        ) : null}
                        {item.label}
                      </M3eMenuItem>
                    </Fragment>
                  ))}
                </M3eMenu>
              </span>
            )}
            {canLogin && (
              <M3eIconButton
                variant="standard"
                size="small"
                title="登录"
                aria-label="登录"
                className="m3-icon-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setLoginOpen(true)
                }}
              >
                <Icon name="key" size={18} />
              </M3eIconButton>
            )}
            <M3eIconButton
              variant="standard"
              size="small"
              title="目录"
              aria-label="目录"
              className="m3-icon-btn"
              onClick={e => {
                if (e.defaultPrevented) return
                setTocOpen(true)
              }}
            >
              <Icon name="list" size={19} />
            </M3eIconButton>
          </div>
        </div>
      </header>

      <dialog
        ref={(el: HTMLDialogElement | null) => {
          if (!el) return
          if (Boolean(tocOpen) && !el.open) el.showModal()
          else if (!Boolean(tocOpen) && el.open) el.close()
        }}
        onCancel={e => {
          e.preventDefault()
          {
            setTocOpen(false)
          }
        }}
        onClick={e => {
          if (e.target === e.currentTarget) {
            {
              setTocOpen(false)
            }
          }
        }}
        className="m3-drawer"
        data-placement={'right'}
        aria-label={'章节目录'}
      >
        <div className="m3-drawer-inner" onClick={e => e.stopPropagation()}>
          <div className="m3-drawer-header">
            <div className="m3-drawer-title">
              {
                <div className="m3-row">
                  <span className="m3-title-md">章节目录</span>
                  <span className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs">
                    <span className="m3-tag-label">{openBook.chapters.length} 章</span>
                  </span>
                </div>
              }
            </div>
            <M3eIconButton
              variant="standard"
              size="small"
              aria-label="关闭"
              onClick={() => {
                {
                  setTocOpen(false)
                }
              }}
            >
              <M3eIcon variant="rounded" name="close" />
            </M3eIconButton>
          </div>
          <div className="m3-drawer-body">
            <div role="list" className="m3-list">
              {openBook.chapters.map((item, itemIndex) => (
                <div
                  key={`${item.index}:${item.url}`}
                  role="listitem"
                  className={[
                    'm3-list-item',
                    itemIndex === index && 'm3-list-item-active',
                    'm3-list-item-rounded',
                    'm3-list-item-clickable',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <button
                    type="button"
                    className="m3-list-item-trigger"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      selectChapter(itemIndex)
                      setTocOpen(false)
                    }}
                  >
                    <span className="m3-list-item-content">
                      <span className="m3-list-item-headline">
                        <span className="m3-truncate m3-block">{item.title}</span>
                      </span>
                    </span>
                  </button>
                  <span className="m3-list-item-end">
                    {item.isVolume ? (
                      <span className="m3-tag m3-tag-outlined m3-tag-neutral m3-tag-xs">
                        <span className="m3-tag-label">卷</span>
                      </span>
                    ) : undefined}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </dialog>

      {loginOpen && (
        <SourceLoginModal
          sourceId={openBook.details.sourceId}
          sourceName={source?.name}
          context={sourceLoginContext(openBook, chapter)}
          onBookRefresh={applyLoginRefresh}
          onClose={() => setLoginOpen(false)}
          onToast={toast.show}
        />
      )}

      <article className="legado-reader-article">
        <h1>{title}</h1>
        {loading && (
          <div className="m3-row" style={{ justifyContent: 'center', padding: '32px 0' }}>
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
            <span className="m3-body-sm m3-muted">正在获取正文…</span>
          </div>
        )}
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
        {!loading && !error && chapter?.isVolume && (
          <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '32px 0' }}>
            这是卷标题
          </div>
        )}
        {!loading &&
          !error &&
          lines.map((line, lineIndex) =>
            line.type === 'image' ? (
              <img
                key={lineIndex}
                className="text-reader-image"
                src={line.src}
                alt={line.alt}
                referrerPolicy="no-referrer"
                loading="lazy"
              />
            ) : (
              <p key={lineIndex}>{line.value}</p>
            ),
          )}
      </article>

      <footer
        style={{
          backgroundColor: 'var(--legado-surface-elevated)',
          borderTop: '1px solid var(--md-sys-color-outline-variant)',
          paddingBottom: 'max(14px, var(--safe-bottom))',
        }}
      >
        <M3eLinearProgressIndicator
          variant="wavy"
          mode="determinate"
          value={progressPct}
          max={100}
          style={{ width: '100%' }}
        />
        <div className="m3-between" style={{ maxWidth: 740, margin: '0 auto', padding: '12px 16px 0' }}>
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            disabled={index <= 0}
            data-tone="neutral"
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented || index <= 0) return
              move(-1)
            }}
          >
            <span slot="icon" className="m3-slot-icon">
              {<Icon name="arrowLeft" size={15} />}
            </span>
            上一章
          </M3eButton>
          <span className="m3-body-xs m3-muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {index + 1} / {openBook.chapters.length} ({progressPct}%)
          </span>
          <M3eButton
            variant="filled"
            size="small"
            type="button"
            disabled={index >= openBook.chapters.length - 1}
            className="m3-btn m3-btn-sm"
            onClick={e => {
              if (e.defaultPrevented || index >= openBook.chapters.length - 1) return
              move(1)
            }}
          >
            下一章
            <span slot="trailing-icon" className="m3-slot-icon m3-btn-end-icon">
              {<Icon name="arrowRight" size={15} />}
            </span>
          </M3eButton>
        </div>
      </footer>
    </main>
  )
}
