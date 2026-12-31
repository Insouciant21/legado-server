import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { useTranslation } from 'react-i18next'
import { api, BookDetails, Chapter, SearchResult, SourceSummary } from '../../api'
import { BookCover } from '../../BookCover'
import { CacheConcurrencyDialog } from '../../CacheConcurrencyDialog'
import { Icon } from '../../icons'
import { applySourceLoginBookRefresh, type OpenBook } from '../../openBook'
import { cleanAuthor, cleanTitle } from '../../searchFilters'
import { ShelfKindTag } from '../../ShelfKindTag'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

function buildFallbackDetails(result: SearchResult): BookDetails {
  return {
    sourceId: result.sourceId,
    name: cleanTitle(result.name) || result.name,
    author: cleanAuthor(result.author) || result.author,
    intro: result.intro,
    coverUrl: result.coverUrl,
    tocUrl: result.tocUrl || result.bookUrl,
    kind: result.kind,
    wordCount: result.wordCount,
    lastChapter: result.lastChapter,
    variables: result.variables,
    bookKind: result.bookKind,
  }
}

export function ExploreBookDetailModal({
  result,
  source,
  inShelfInitial,
  onRead,
  onOpenShelf,
  onShelfChanged,
  onClose,
}: {
  result: SearchResult
  source?: SourceSummary
  inShelfInitial: boolean
  onRead: (book: OpenBook) => void
  onOpenShelf: () => void
  onShelfChanged: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [details, setDetails] = useState<BookDetails>(() => buildFallbackDetails(result))
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [inShelf, setInShelf] = useState<boolean>(inShelfInitial)
  const [shelfBusy, setShelfBusy] = useState(false)
  const [cacheBusy, setCacheBusy] = useState(false)
  const [cacheConcurrencyOpen, setCacheConcurrencyOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [introExpanded, setIntroExpanded] = useState(false)

  const loadBook = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const ctx = {
        name: result.name,
        author: result.author,
        tocUrl: result.tocUrl,
        bookKind: result.bookKind,
        variables: result.variables,
      }
      const fetchedDetails = await api.details(result.sourceId, result.bookUrl, ctx)
      const mergedDetails: BookDetails = {
        ...fetchedDetails,
        name: cleanTitle(fetchedDetails.name) || cleanTitle(result.name) || result.name,
        author: cleanAuthor(fetchedDetails.author) || cleanAuthor(result.author) || result.author,
        coverUrl: fetchedDetails.coverUrl || result.coverUrl,
        intro: fetchedDetails.intro || result.intro,
        kind: fetchedDetails.kind || result.kind,
        wordCount: fetchedDetails.wordCount || result.wordCount,
        lastChapter: fetchedDetails.lastChapter || result.lastChapter,
        bookKind: fetchedDetails.bookKind || result.bookKind,
        variables: { ...(result.variables || {}), ...(fetchedDetails.variables || {}) },
      }
      setDetails(mergedDetails)
      const tocUrl = mergedDetails.tocUrl || result.tocUrl || result.bookUrl
      const fetchedChapters = await api.chapters(result.sourceId, result.bookUrl, tocUrl, {
        name: mergedDetails.name,
        author: mergedDetails.author,
        tocUrl,
        bookKind: mergedDetails.bookKind,
        variables: mergedDetails.variables,
      })
      setChapters(fetchedChapters)
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取书籍详情失败')
    } finally {
      setLoading(false)
    }
  }, [result])

  useEffect(() => {
    void loadBook()
  }, [loadBook])

  const openBook: OpenBook = {
    details,
    bookUrl: result.bookUrl,
    chapters,
    bookKind: details.bookKind,
  }

  const addToShelf = async () => {
    if (shelfBusy) return
    setShelfBusy(true)
    try {
      await api.addToBookshelf({
        sourceId: details.sourceId,
        bookUrl: result.bookUrl,
        name: details.name,
        author: details.author,
        tocUrl: details.tocUrl || result.bookUrl,
        coverUrl: details.coverUrl || undefined,
        bookKind: details.bookKind,
        catalogChapters: chapters.length,
      })
      setInShelf(true)
      onShelfChanged()
      toast.success(`《${details.name}》已加入书架`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加入书架失败')
    } finally {
      setShelfBusy(false)
    }
  }

  const cacheBook = async (chapterConcurrency?: number) => {
    if (cacheBusy || shelfBusy) return
    setCacheBusy(true)
    try {
      if (!inShelf) {
        await api.addToBookshelf({
          sourceId: details.sourceId,
          bookUrl: result.bookUrl,
          name: details.name,
          author: details.author,
          tocUrl: details.tocUrl || result.bookUrl,
          coverUrl: details.coverUrl || undefined,
          bookKind: details.bookKind,
          catalogChapters: chapters.length,
        })
        setInShelf(true)
        onShelfChanged()
      }
      await api.cacheBookshelfBook(details.sourceId, result.bookUrl, chapterConcurrency)
      setCacheConcurrencyOpen(false)
      toast.success(
        chapterConcurrency == null
          ? `《${details.name}》已加入全本缓存队列`
          : `《${details.name}》已按 ${chapterConcurrency} 章并发加入缓存队列`,
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '启动缓存失败')
    } finally {
      setCacheBusy(false)
    }
  }

  const latestChapter = chapters.at(-1)
  const childDialogOpen = loginOpen || cacheConcurrencyOpen

  return (
    <>
      <M3eDialog open className="m3-dialog m3-dialog-lg  " disableClose={childDialogOpen} onClosed={onClose}>
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between" style={{ gap: 8, width: '100%' }}>
              <span className="m3-truncate">{details.name}</span>
              <div className="m3-row" style={{ flexShrink: 0, gap: 4 }}>
                {source?.hasLogin && (
                  <M3eButton
                    variant="text"
                    size="extra-small"
                    type="button"
                    disabled={loading}
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented || loading) return
                      setLoginOpen(true)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="key" size={14} />}
                    </span>
                    登录
                  </M3eButton>
                )}
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  aria-label="关闭"
                  className="m3-icon-btn m3-icon-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    onClose?.()
                  }}
                >
                  <Icon name="close" size={18} />
                </M3eIconButton>
              </div>
            </div>
          }
        </div>
        <div className="m3-dialog-body">
          <div className="m3-stack m3-gap-4">
            <div className="m3-row" style={{ alignItems: 'flex-start', gap: 16 }}>
              <div style={{ width: 88, position: 'relative' }} className="legado-cover-frame">
                <BookCover coverUrl={details.coverUrl} name={details.name} />
                <ShelfKindTag bookKind={details.bookKind} />
              </div>
              <div className="m3-stack" style={{ flex: 1, gap: 8, minWidth: 0 }}>
                <span className="m3-body-sm m3-muted">
                  {details.author || t('common.unknownAuthor', '未知作者')}
                  {source?.name ? ` · ${source.name}` : ''}
                </span>
                <div className="m3-row-wrap m3-gap-1-5">
                  {details.kind && (
                    <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                      <span className="m3-tag-label">{details.kind}</span>
                    </span>
                  )}
                  {details.wordCount && (
                    <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                      <span className="m3-tag-label">{details.wordCount}</span>
                    </span>
                  )}
                  {!loading && (
                    <span className="m3-tag m3-tag-tonal m3-tag-primary">
                      <span className="m3-tag-label">{chapters.length} 章</span>
                    </span>
                  )}
                </div>
                {(details.lastChapter || latestChapter) && (
                  <span className="m3-body-xs m3-muted m3-truncate">
                    最新：{details.lastChapter || latestChapter!.title}
                  </span>
                )}
                <div className="m3-row-wrap" style={{ gap: 8, paddingTop: 4 }}>
                  <M3eButton
                    variant={inShelf ? 'tonal' : 'filled'}
                    size="small"
                    type="button"
                    disabled={shelfBusy || loading || Boolean(error)}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented || shelfBusy || loading || Boolean(error) || false) return
                      if (inShelf) {
                        onOpenShelf()
                      } else {
                        void addToShelf()
                      }
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name={inShelf ? 'check' : 'plus'} size={15} />}
                    </span>
                    {inShelf ? '在书架中' : '加入书架'}
                  </M3eButton>
                  <M3eButton
                    variant="outlined"
                    size="small"
                    type="button"
                    loading={cacheBusy}
                    disabled={loading || Boolean(error) || cacheBusy || shelfBusy}
                    data-tone="neutral"
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (
                        e.defaultPrevented ||
                        loading ||
                        Boolean(error) ||
                        cacheBusy ||
                        shelfBusy ||
                        cacheBusy
                      )
                        return
                      if ((details.bookKind ?? 'novel') === 'novel') setCacheConcurrencyOpen(true)
                      else void cacheBook()
                    }}
                  >
                    <M3eLoadingIndicator slot="loading-indicator" />
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="cloudDownload" size={15} />}
                    </span>
                    缓存全本
                  </M3eButton>
                  <M3eButton
                    variant="text"
                    size="small"
                    type="button"
                    disabled={loading || Boolean(error) || chapters.length === 0}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented || loading || Boolean(error) || chapters.length === 0) return
                      onRead(openBook)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="bookOpen" size={15} />}
                    </span>
                    阅读
                  </M3eButton>
                </div>
              </div>
            </div>

            {loading ? (
              <div className="m3-row" style={{ justifyContent: 'center', padding: '24px 0', gap: 10 }}>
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
                <span className="m3-body-sm m3-muted">获取详情与目录…</span>
              </div>
            ) : error ? (
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{error}</div>
                  </div>
                  <div className="m3-alert-action">
                    {
                      <M3eButton
                        variant="outlined"
                        size="extra-small"
                        type="button"
                        data-tone="neutral"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          void loadBook()
                        }}
                      >
                        重试
                      </M3eButton>
                    }
                  </div>
                </div>
              </div>
            ) : (
              <div className="m3-stack m3-gap-3-5">
                {details.intro && (
                  <div className="m3-surface-box m3-stack m3-gap-1-5">
                    <span className="m3-body-xs m3-muted m3-strong">简介</span>
                    <div
                      className={introExpanded ? 'm3-body-sm' : 'm3-body-sm m3-clamp-2'}
                      style={{ whiteSpace: 'pre-line', WebkitLineClamp: introExpanded ? undefined : 4 }}
                    >
                      {details.intro}
                    </div>
                    {details.intro.length > 120 && (
                      <M3eButton
                        variant="text"
                        size="extra-small"
                        type="button"
                        className="m3-btn m3-btn-xs"
                        style={{ alignSelf: 'flex-start' }}
                        onClick={e => {
                          if (e.defaultPrevented) return
                          setIntroExpanded(v => !v)
                        }}
                      >
                        {introExpanded ? '收起简介' : '展开简介'}
                      </M3eButton>
                    )}
                  </div>
                )}

                {chapters.length > 0 && (
                  <div className="m3-stack m3-gap-2">
                    <div className="m3-between">
                      <span className="m3-title-sm">目录预览</span>
                      <span className="m3-body-xs m3-muted">共 {chapters.length} 章</span>
                    </div>
                    <div className="m3-grid-2 m3-gap-1-5">
                      {chapters.slice(0, 16).map(item => (
                        <div
                          key={`${item.index}-${item.url}`}
                          className="m3-between"
                          style={{
                            padding: '8px 12px',
                            borderRadius: 10,
                            backgroundColor: item.isVolume
                              ? 'var(--md-sys-color-surface-container-high)'
                              : 'var(--md-sys-color-surface-container-low)',
                            border: '1px solid var(--md-sys-color-outline-variant)',
                          }}
                        >
                          <span
                            className="m3-body-xs m3-truncate"
                            style={{ fontWeight: item.isVolume ? 600 : 400 }}
                          >
                            {item.title}
                          </span>
                          {(item.isVip || item.isPay || item.tag || item.wordCount) && (
                            <span className="m3-body-xs m3-muted m3-shrink-0">
                              {[
                                item.isVip ? 'VIP' : '',
                                item.isPay ? '已购' : '',
                                item.tag || '',
                                item.wordCount || '',
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </M3eDialog>

      {loginOpen && (
        <SourceLoginModal
          sourceId={details.sourceId}
          sourceName={source?.name}
          context={{
            book: {
              sourceId: details.sourceId,
              bookUrl: result.bookUrl,
              name: details.name,
              author: details.author,
              tocUrl: details.tocUrl,
              bookKind: details.bookKind,
              variables: details.variables,
            },
          }}
          onBookRefresh={refresh => {
            const updated = applySourceLoginBookRefresh(openBook, refresh)
            setDetails(updated.details)
            setChapters(updated.chapters)
          }}
          onClose={() => {
            setLoginOpen(false)
            void loadBook()
          }}
          onToast={toast.show}
        />
      )}

      {cacheConcurrencyOpen && (
        <CacheConcurrencyDialog
          bookName={details.name}
          busy={cacheBusy}
          onCancel={() => setCacheConcurrencyOpen(false)}
          onConfirm={chapterConcurrency => void cacheBook(chapterConcurrency)}
        />
      )}
    </>
  )
}
