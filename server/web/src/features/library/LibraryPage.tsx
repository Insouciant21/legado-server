import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api, SourceGroupSummary, SourceSummary } from '../../api'
import { BookCover } from '../../BookCover'
import { CacheConcurrencyDialog } from '../../CacheConcurrencyDialog'
import { Icon } from '../../icons'
import { isLocalBook } from '../../localBook'
import { sourceLoginContext, type OpenBook } from '../../openBook'
import { SearchBox } from '../../SearchBox'
import { cleanAuthor, cleanTitle, filterSearchGroups, isExactMatch, isPopularMatch, SearchFilters, SortMode } from '../../searchFilters'
import { removeGroupSourceOverrides, SearchScopeBar } from '../../SearchScopeBar'
import { SearchScopePickerModal } from '../../SearchScopePickerModal'
import { groupSearchResults, searchStore, SourceChoice, useSearchStore } from '../../searchStore'
import { clearStoredInspections, getInitialOrStoredInspections, inspectAllSourcesConcurrently, SourceHealthInspection } from '../../sourceInspector'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

function SourceChoiceList({
  choices,
  inspections,
  active,
  onChoose,
  onRecheck,
  checking,
}: {
  choices: SourceChoice[]
  inspections: Map<string, SourceHealthInspection>
  active?: string
  onChoose: (choice: SourceChoice) => void
  onRecheck: () => void
  checking: boolean
}) {
  const { t } = useTranslation()

  const sortedChoices = useMemo(() => {
    return [...choices].sort((a, b) => {
      const keyA = `${a.result.sourceId}\u0000${a.result.bookUrl}`
      const keyB = `${b.result.sourceId}\u0000${b.result.bookUrl}`
      const inspA = inspections.get(keyA)
      const inspB = inspections.get(keyB)
      const scoreA = inspA ? inspA.score : (a.status === 'loaded' ? 5000 : 0)
      const scoreB = inspB ? inspB.score : (b.status === 'loaded' ? 5000 : 0)
      if (scoreB !== scoreA) return scoreB - scoreA
      return (inspB?.totalChapters ?? 0) - (inspA?.totalChapters ?? 0)
    })
  }, [choices, inspections])

  const completedCount = useMemo(() => {
    let count = 0
    for (const choice of choices) {
      const insp = inspections.get(`${choice.result.sourceId}\u0000${choice.result.bookUrl}`)
      if (insp && insp.status !== 'checking' && insp.status !== 'idle') count++
    }
    return count
  }, [choices, inspections])

  return (
    <div className="m3-surface-box m3-stack" aria-label={t('source.sourceChoicesList', '可用书源切换列表')}>
      <div className="m3-between">
        <div className="m3-row">
          <span className="m3-title-sm">
            {t('source.availableSources', '可用书源 ({{count}})', { count: choices.length })}
          </span>
          {checking && (
            <span className="m3-body-xs m3-muted">
              {completedCount}/{choices.length}
            </span>
          )}
        </div>
        <M3eButton
          variant="outlined"
          size="extra-small"
          type="button"
          disabled={checking}
          data-tone="neutral"
          className="m3-btn m3-btn-xs"
          onClick={e => {
            if (e.defaultPrevented || checking) return
            onRecheck?.()
          }}
        >
          <span slot="icon" className="m3-slot-icon">
            {<Icon name="refresh" size={14} className={checking ? 'spin' : ''} />}
          </span>
          {checking ? t('source.probing', '探测中') : t('source.recheck', '重新校验')}
        </M3eButton>
      </div>

      <div className="m3-grid-2">
        {sortedChoices.map(choice => {
          const key = `${choice.result.sourceId}\u0000${choice.result.bookUrl}`
          const isSelected = active === choice.result.bookUrl
          const isLoading = choice.status === 'loading'
          const inspection = inspections.get(key)

          let badge = null
          let statusText = ''

          if (inspection) {
            if (inspection.status === 'checking') {
              badge = (
                <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                  <span className="m3-tag-label">{t('source.probingWithDots', '探测中')}</span>
                </span>
              )
            } else if (inspection.status === 'valid') {
              badge = (
                <span className="m3-tag m3-tag-tonal m3-tag-success m3-tag-xs">
                  <span className="m3-tag-label">{t('source.healthBadgeValid', '可读')}</span>
                </span>
              )
              statusText = `${inspection.totalChapters ?? 0} 章 · 均 ${inspection.avgLateChapterLength ?? 0} 字`
            } else if (inspection.status === 'vip_restricted') {
              badge = (
                <span className="m3-tag m3-tag-tonal m3-tag-warning m3-tag-xs">
                  <span className="m3-tag-label">{t('source.healthBadgeVip', 'VIP')}</span>
                </span>
              )
              statusText = `${inspection.totalChapters ?? 0} 章 · 均 ${inspection.avgLateChapterLength ?? 0} 字`
            } else if (inspection.status === 'incomplete') {
              badge = (
                <span className="m3-tag m3-tag-tonal m3-tag-warning m3-tag-xs">
                  <span className="m3-tag-label">{t('source.healthBadgeIncomplete', '残卷')}</span>
                </span>
              )
              statusText = `${inspection.totalChapters ?? 0} 章`
            } else if (inspection.status === 'error') {
              badge = (
                <span className="m3-tag m3-tag-tonal m3-tag-error m3-tag-xs">
                  <span className="m3-tag-label">{t('source.healthBadgeError', '异常')}</span>
                </span>
              )
              statusText =
                inspection.error === '目录为空'
                  ? t('source.emptyToc', '目录为空')
                  : inspection.error === '书源连接失败'
                    ? t('source.connectFailed', '连接失败')
                    : inspection.error || ''
            }
          } else if (isLoading) {
            statusText = t('source.readingToc', '读取中...')
          } else if (choice.status === 'error') {
            statusText = t('source.failedToLoadToc', '目录读取失败')
          } else if (choice.status === 'loaded' && choice.book) {
            statusText = `${choice.book.chapters.length} 章`
          }

          return (
            <M3eCard
              key={key}
              variant={isSelected ? 'outlined' : 'outlined'}
              actionable={!isLoading}
              className={[
                'm3-card',
                'm3-card-' + (isSelected ? 'outlined' : 'outlined'),
                isSelected && 'm3-card-selected',
              ]
                .filter(Boolean)
                .join(' ')}
              style={
                {
                  '--legado-card-padding': '10px 12px',
                  cursor: isLoading ? 'wait' : 'pointer',
                } as CSSProperties
              }
              onClick={e => {
                const path = e.composedPath ? e.composedPath() : [e.target]
                for (const n of path) {
                  if (n === e.currentTarget) break
                  if (n instanceof HTMLElement) {
                    if (
                      n.closest(
                        'm3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-slider, m3e-filter-chip, m3e-assist-chip',
                      ) ||
                      n.tagName === 'BUTTON' ||
                      n.tagName === 'INPUT' ||
                      (n.tagName === 'A' && n.getAttribute('href'))
                    )
                      return
                  }
                }
                if (!isLoading) onChoose(choice)
              }}
            >
              <div className="m3-card-body">
                <div className="m3-stack m3-gap-1">
                  <div className="m3-between m3-gap-2">
                    <span className="m3-body-sm m3-truncate m3-strong">{choice.result.sourceId}</span>
                    {badge}
                  </div>
                  {statusText && (
                    <span className="m3-body-xs m3-truncate" style={{ opacity: isSelected ? 1 : 0.8 }}>
                      {statusText}
                    </span>
                  )}
                </div>
              </div>
            </M3eCard>
          )
        })}
      </div>
    </div>
  )
}

function BookDetailModal({
  book,
  choices,
  source,
  loading,
  error,
  onChooseSource,
  onRead,
  onOpenShelf,
  onClose,
}: {
  book: OpenBook
  choices: SourceChoice[]
  source?: SourceSummary
  loading: boolean
  error: string
  onChooseSource: (choice: SourceChoice) => void
  onRead: (book: OpenBook) => void
  onOpenShelf: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [introExpanded, setIntroExpanded] = useState(false)
  const [inspections, setInspections] = useState<Map<string, SourceHealthInspection>>(() =>
    getInitialOrStoredInspections(choices.map(c => c.result)),
  )
  const [checking, setChecking] = useState(false)
  const [inShelf, setInShelf] = useState<boolean | null>(null)
  const [shelfBusy, setShelfBusy] = useState(false)
  const [cacheBusy, setCacheBusy] = useState(false)
  const [cacheConcurrencyOpen, setCacheConcurrencyOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const abortControllerRef = useRef<AbortController | null>(null)
  const cancelInspectRef = useRef(false)

  const latestChapter = book.chapters.at(-1)
  const availableSources = choices.length
  const canLogin = !isLocalBook({ sourceId: book.details.sourceId, bookUrl: book.bookUrl }) && source?.hasLogin !== false
  const childDialogOpen = loginOpen || cacheConcurrencyOpen

  const runInspection = useCallback((forceRefresh = false) => {
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    cancelInspectRef.current = false
    const rawSources = choices.map(c => c.result)
    if (forceRefresh) {
      clearStoredInspections(rawSources)
      setInspections(getInitialOrStoredInspections(rawSources))
    }
    setChecking(true)
    void inspectAllSourcesConcurrently(
      rawSources,
      3,
      updated => {
        if (!cancelInspectRef.current && !controller.signal.aborted) setInspections(updated)
      },
      () => cancelInspectRef.current || controller.signal.aborted,
      undefined,
      controller.signal,
    ).finally(() => {
      if (!cancelInspectRef.current && !controller.signal.aborted) setChecking(false)
    })
  }, [choices])

  useEffect(() => {
    if (loading || error) return
    runInspection()
    return () => {
      cancelInspectRef.current = true
      abortControllerRef.current?.abort()
    }
  }, [runInspection, loading, error])

  const handleClose = useCallback(() => {
    cancelInspectRef.current = true
    abortControllerRef.current?.abort()
    onClose()
  }, [onClose])

  useEffect(() => {
    if (loading || error) return
    let active = true
    void api.bookshelf().then(items => {
      if (!active) return
      const found = items.some(
        item => (item.sourceId === book.details.sourceId && item.bookUrl === book.bookUrl) ||
          (cleanTitle(item.name).toLowerCase() === cleanTitle(book.details.name).toLowerCase() &&
            (cleanAuthor(item.author) || '').toLowerCase() === (cleanAuthor(book.details.author) || '').toLowerCase()),
      )
      setInShelf(found)
    }).catch(() => {
      if (active) setInShelf(false)
    })
    return () => { active = false }
  }, [book.details.sourceId, book.bookUrl, book.details.name, book.details.author, loading, error])

  const toggleShelf = async () => {
    if (shelfBusy) return
    setShelfBusy(true)
    try {
      if (inShelf) {
        await api.removeFromBookshelf(book.details.sourceId, book.bookUrl)
        setInShelf(false)
        toast.info(t('shelf.removedFromShelfToast', { name: book.details.name, defaultValue: `《${book.details.name}》已移出书架` }))
      } else {
        const fallbackCover = book.details.coverUrl || choices.find(c => c.result.coverUrl?.trim())?.result.coverUrl?.trim()
        await api.addToBookshelf({
          sourceId: book.details.sourceId,
          bookUrl: book.bookUrl,
          name: book.details.name,
          author: book.details.author,
          tocUrl: book.details.tocUrl,
          coverUrl: fallbackCover || undefined,
          alternateSources: choices.map(c => c.result).filter(s => s.sourceId !== book.details.sourceId || s.bookUrl !== book.bookUrl),
          catalogChapters: book.chapters.length,
        })
        setInShelf(true)
        toast.success(t('shelf.addedToShelfToast', { name: book.details.name, defaultValue: `《${book.details.name}》已加入书架` }))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shelf.toggleShelfFailed', { defaultValue: '操作书架失败' }))
    } finally {
      setShelfBusy(false)
    }
  }

  const cacheBook = async (chapterConcurrency?: number) => {
    if (cacheBusy || shelfBusy) return
    setCacheBusy(true)
    try {
      if (inShelf !== true) {
        const fallbackCover = book.details.coverUrl || choices.find(choice => choice.result.coverUrl?.trim())?.result.coverUrl?.trim()
        await api.addToBookshelf({
          sourceId: book.details.sourceId,
          bookUrl: book.bookUrl,
          name: book.details.name,
          author: book.details.author,
          tocUrl: book.details.tocUrl,
          coverUrl: fallbackCover || undefined,
          alternateSources: choices.map(choice => choice.result).filter(s => s.sourceId !== book.details.sourceId || s.bookUrl !== book.bookUrl),
          catalogChapters: book.chapters.length,
        })
        setInShelf(true)
      }
      await api.cacheBookshelfBook(book.details.sourceId, book.bookUrl, chapterConcurrency)
      setCacheConcurrencyOpen(false)
      toast.success(chapterConcurrency == null
        ? t('shelf.cacheStartedToast', { name: book.details.name, defaultValue: `《${book.details.name}》已加入全本缓存队列` })
        : t('shelf.cacheStartedWithConcurrency', {
            name: book.details.name,
            count: chapterConcurrency,
            defaultValue: `《${book.details.name}》已按 ${chapterConcurrency} 章并发加入缓存队列`,
          }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shelf.cacheStartFailed', '启动缓存失败'))
    } finally {
      setCacheBusy(false)
    }
  }

  const handleSelectChoice = (choice: SourceChoice) => {
    const key = `${choice.result.sourceId}\u0000${choice.result.bookUrl}`
    const insp = inspections.get(key)
    const fallbackCover = book.details.coverUrl || choices.find(c => c.result.coverUrl?.trim())?.result.coverUrl?.trim()
    const fallbackIntro = book.details.intro || choices.find(c => c.result.intro?.trim())?.result.intro?.trim()

    if (insp?.book) {
      const mergedBook: OpenBook = {
        ...insp.book,
        details: {
          ...insp.book.details,
          name: (cleanTitle(insp.book.details.name) && cleanTitle(insp.book.details.name) !== '未命名书籍' && cleanTitle(insp.book.details.name) !== '未知书名')
            ? cleanTitle(insp.book.details.name)
            : book.details.name,
          author: cleanAuthor(insp.book.details.author) || book.details.author,
          coverUrl: insp.book.details.coverUrl || fallbackCover || undefined,
          intro: insp.book.details.intro || fallbackIntro || undefined,
          alternateSources: choices.map(c => c.result).filter(s => s.sourceId !== choice.result.sourceId || s.bookUrl !== choice.result.bookUrl),
        },
      }
      onChooseSource({ ...choice, book: mergedBook, status: 'loaded' })
    } else {
      onChooseSource(choice)
    }
  }

  return (
    <>
      <M3eDialog
        open
        className="m3-dialog m3-dialog-xl m3-book-detail  "
        disableClose={childDialogOpen}
        onClosed={handleClose}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between">
              <span className="m3-clamp-2" title={book.details.name}>
                {book.details.name}
              </span>
              <div className="m3-row m3-shrink-0">
                {canLogin && (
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
                    {t('source.loginButton', '登录')}
                  </M3eButton>
                )}
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  aria-label={t('common.close', '关闭')}
                  className="m3-icon-btn m3-icon-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    handleClose?.()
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
            <div className="m3-row-wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
              <div style={{ width: 88 }} className="legado-cover-frame">
                <BookCover coverUrl={book.details.coverUrl} name={book.details.name} />
              </div>
              <div className="m3-stack" style={{ flex: '1 1 144px', gap: 8 }}>
                <span className="m3-body-sm m3-muted">
                  {book.details.author || t('common.unknownAuthor', '未知作者')}
                </span>
                <div className="m3-row-wrap m3-gap-1-5">
                  {book.details.kind && (
                    <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                      <span className="m3-tag-label">{book.details.kind}</span>
                    </span>
                  )}
                  {book.details.wordCount && (
                    <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                      <span className="m3-tag-label">{book.details.wordCount}</span>
                    </span>
                  )}
                  <span className="m3-tag m3-tag-tonal m3-tag-primary">
                    <span className="m3-tag-label">
                      {t('reader.totalChapters', {
                        count: book.chapters.length,
                        defaultValue: `${book.chapters.length} 章`,
                      })}
                    </span>
                  </span>
                  {availableSources > 1 && (
                    <span className="m3-tag m3-tag-tonal m3-tag-warning">
                      <span className="m3-tag-label">{availableSources} 源</span>
                    </span>
                  )}
                </div>
                {(book.details.lastChapter || latestChapter) && (
                  <span className="m3-body-xs m3-muted m3-truncate">
                    最新：{book.details.lastChapter || latestChapter!.title}
                  </span>
                )}
                <div className="m3-row-wrap" style={{ paddingTop: 4 }}>
                  <M3eButton
                    variant={inShelf ? 'tonal' : 'filled'}
                    size="small"
                    type="button"
                    disabled={shelfBusy || inShelf === null || loading || Boolean(error)}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (
                        e.defaultPrevented ||
                        shelfBusy ||
                        inShelf === null ||
                        loading ||
                        Boolean(error) ||
                        false
                      )
                        return
                      if (inShelf) {
                        onOpenShelf()
                      } else {
                        toggleShelf()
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
                      if ((book.details.bookKind ?? 'novel') === 'novel') setCacheConcurrencyOpen(true)
                      else void cacheBook()
                    }}
                  >
                    <M3eLoadingIndicator slot="loading-indicator" />
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="cloudDownload" size={15} />}
                    </span>
                    {cacheBusy ? t('shelf.startingCache', '启动中...') : '缓存全本'}
                  </M3eButton>
                  <M3eButton
                    variant="text"
                    size="small"
                    type="button"
                    disabled={loading || Boolean(error) || book.chapters.length === 0}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented || loading || Boolean(error) || book.chapters.length === 0)
                        return
                      onRead(book)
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
              <div className="m3-row" style={{ justifyContent: 'center', padding: '28px 0' }} role="status">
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
                <span className="m3-body-sm m3-muted">
                  {t('library.loadingBookDetail', '正在获取书籍详情与目录…')}
                </span>
              </div>
            ) : error ? (
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{error}</div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="m3-stack m3-gap-3-5">
                {choices.length > 1 && (
                  <SourceChoiceList
                    choices={choices}
                    inspections={inspections}
                    active={book.bookUrl}
                    onChoose={handleSelectChoice}
                    onRecheck={() => runInspection(true)}
                    checking={checking}
                  />
                )}

                {book.details.intro && (
                  <div className="m3-surface-box m3-stack m3-gap-1-5">
                    <span className="m3-body-xs m3-muted m3-strong">{t('shelf.bookIntro', '书籍简介')}</span>
                    <div
                      className={introExpanded ? 'm3-body-sm' : 'm3-body-sm m3-clamp-2'}
                      style={{ whiteSpace: 'pre-line', WebkitLineClamp: introExpanded ? undefined : 4 }}
                    >
                      {book.details.intro}
                    </div>
                    {book.details.intro.length > 120 && (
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
                        {introExpanded
                          ? t('shelf.collapseIntro', '收起简介')
                          : t('shelf.expandIntro', '展开简介')}
                      </M3eButton>
                    )}
                  </div>
                )}

                <div className="m3-stack m3-gap-2">
                  <div className="m3-between">
                    <span className="m3-title-sm">{t('reader.previewToc', '目录预览')}</span>
                    <span className="m3-body-xs m3-muted">
                      {t('reader.totalChapters', {
                        count: book.chapters.length,
                        defaultValue: `共 ${book.chapters.length} 章`,
                      })}
                    </span>
                  </div>
                  <div className="m3-grid-2 m3-gap-1-5">
                    {book.chapters.slice(0, 16).map(item => (
                      <div
                        key={item.url}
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
                              item.isVip ? t('reader.vip', 'VIP') : '',
                              item.isPay ? t('reader.purchased', '已购') : '',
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
              </div>
            )}
          </div>
        </div>
      </M3eDialog>

      {loginOpen && (
        <SourceLoginModal
          sourceId={book.details.sourceId}
          sourceName={source?.name}
          context={sourceLoginContext(book)}
          onBookRefresh={searchStore.applyLoginBookRefresh}
          onClose={() => setLoginOpen(false)}
          onToast={toast.show}
        />
      )}
      {cacheConcurrencyOpen && (
        <CacheConcurrencyDialog
          bookName={book.details.name}
          busy={cacheBusy}
          onCancel={() => setCacheConcurrencyOpen(false)}
          onConfirm={chapterConcurrency => void cacheBook(chapterConcurrency)}
        />
      )}
    </>
  )
}

function HighlightText({ text, keyword }: { text: string; keyword: string }) {
  const cleanK = cleanTitle(keyword).trim()
  if (!cleanK || !text) return <>{text}</>

  const escaped = cleanK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))

  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === cleanK.toLowerCase() ? (
          <mark key={i} className="legado-highlight">{part}</mark>
        ) : (
          part
        ),
      )}
    </>
  )
}

export default function LibraryPage({
  sources,
  onRead,
  onOpenShelf,
}: {
  sources: SourceSummary[]
  onRead: (book: OpenBook) => void
  onOpenShelf: () => void
}) {
  const { t } = useTranslation()
  const search = useSearchStore()
  const [sourceGroups, setSourceGroups] = useState<SourceGroupSummary[]>([])
  const [allSources, setAllSources] = useState<SourceSummary[] | null>(null)
  const [showScopePicker, setShowScopePicker] = useState(false)

  useEffect(() => {
    let active = true
    void api.sourceGroups().then(setSourceGroups).catch(() => undefined)
    void api.sources().then(result => {
      if (active) setAllSources(result)
    }).catch(() => undefined)
    return () => { active = false }
  }, [sources])

  const groups = useMemo(() => groupSearchResults(search.results), [search.results])
  const visibleGroups = useMemo(() => filterSearchGroups(groups, search.filters, search.keyword), [groups, search.filters, search.keyword])
  const hasFilters = Boolean(
    search.filters.query ||
    search.filters.minimumSources > 1 ||
    search.filters.withIntro ||
    search.filters.withCover ||
    search.filters.sortMode !== 'smart',
  )
  const completed = search.progress?.completedSources ?? 0
  const total = search.progress?.totalSources ?? 0
  const failures = search.progress?.failedSources ?? 0
  const empty = search.progress?.emptySources ?? 0
  const searchFinished = !search.loading && (search.progress?.type === 'done' || Boolean(search.message))
  const scopeSources = allSources ?? sources
  const enabledSources = scopeSources.filter(source => source.enabled).length
  const isInitialLanding = !search.loading && !search.stopped && groups.length === 0 && !searchFinished && !search.message

  const failureCategoryLabels = {
    verification: t('library.searchFailure.verification', '待验证'),
    network: t('library.searchFailure.network', '网络失败'),
    rule: t('library.searchFailure.rule', '规则失败'),
    unknown: t('library.searchFailure.unknown', '未知失败'),
  }

  return (
    <div className="m3-stack" style={{ gap: 18 }}>
      <div
        className="m3-stack"
        style={{
          gap: 14,
          maxWidth: isInitialLanding ? 740 : undefined,
          width: '100%',
          margin: isInitialLanding ? '0 auto' : undefined,
          paddingTop: isInitialLanding ? 'clamp(20px, 6vh, 64px)' : 0,
        }}
      >
        <div className="m3-between">
          <h1 className={isInitialLanding ? 'm3-title-lg' : 'm3-title-lg m3-desktop-title'}>
            {t('header.findBooks', '找书')}
          </h1>
          <span
            className="m3-tag m3-tag-tonal m3-tag-neutral"
            style={{ ...{ marginLeft: 'auto' } } as CSSProperties}
          >
            <span className="m3-tag-label">
              {t('library.enabledSourceTag', '{{enabled}} / {{total}} 已启用', {
                enabled: enabledSources,
                total: scopeSources.length,
              })}
            </span>
          </span>
        </div>

        <SearchBox
          keyword={search.keyword}
          loading={search.loading}
          onChange={search.setKeyword}
          onSubmit={() => search.startSearch()}
          onStop={search.stopSearch}
        />

        <SearchScopeBar
          groups={sourceGroups}
          sources={scopeSources}
          selectedGroups={search.selectedGroups}
          selectedSourceIds={search.selectedSourceIds}
          onSelectAll={() => search.setSearchScope([], [])}
          onToggleGroup={group => {
            const selected = search.selectedGroups.includes(group)
            const next = selected
              ? search.selectedGroups.filter(item => item !== group)
              : [...search.selectedGroups, group]
            search.setSelectedGroups(next)
            if (!selected && search.selectedSourceIds.length > 0) {
              void api
                .sourcePicker('', [group])
                .then(result => {
                  const sourceIds = removeGroupSourceOverrides(
                    searchStore.getSnapshot().selectedSourceIds,
                    result.items.map(item => item.id),
                  )
                  searchStore.setSelectedSourceIds(sourceIds)
                })
                .catch(() => undefined)
            }
          }}
          onOpenPicker={() => setShowScopePicker(true)}
        />
      </div>

      {showScopePicker && (
        <SearchScopePickerModal
          selectedGroups={search.selectedGroups}
          selectedSourceIds={search.selectedSourceIds}
          onApply={(nextGroups, sourceIds) => search.setSearchScope(nextGroups, sourceIds)}
          onClose={() => setShowScopePicker(false)}
        />
      )}

      {(search.loading || search.stopped) && (
        <div className="m3-surface-box m3-stack m3-gap-2">
          <span className="m3-body-xs m3-muted">
            {search.stopped
              ? `已停止 · ${groups.length} 本`
              : `${groups.length} 本 · ${completed}/${total} 书源` +
                (failures ? ` · ${failures} 失败` : '') +
                (empty ? ` · ${empty} 无结果` : '')}
          </span>
          {search.loading && total > 0 && (
            <M3eLinearProgressIndicator
              variant="wavy"
              mode="determinate"
              value={Math.max(4, Math.round((completed / total) * 100))}
              max={100}
              style={{ width: '100%' }}
            />
          )}
        </div>
      )}

      {searchFinished && groups.length === 0 && (
        <M3eCard variant="filled" className="m3-card m3-empty-card">
          <div className="m3-card-body m3-empty-card-body">
            <div className="m3-empty">
              <div className="m3-empty-icon">{<Icon name="search" size={22} />}</div>
              <div className="m3-empty-title">{t('library.noMatches', '没有匹配结果')}</div>
            </div>
          </div>
        </M3eCard>
      )}

      {search.sourceFailures.length > 0 && (
        <div className="m3-card m3-collapse-card">
          <details className="m3-collapse">
            <summary className="m3-collapse-summary">
              <span className="m3-collapse-label">
                {t('library.searchFailureDetails', {
                  count: search.sourceFailures.length,
                  defaultValue: `失败书源（${search.sourceFailures.length}）`,
                })}
              </span>
              <span className="m3-collapse-chevron" aria-hidden="true">
                <Icon name="chevronDown" size={18} />
              </span>
            </summary>
            <hr className="m3-divider-hr" />
            <div className="m3-collapse-body">
              <div className="m3-stack" style={{ gap: 6, maxHeight: 220, overflowY: 'auto' }}>
                {search.sourceFailures.map(failure => (
                  <div key={failure.sourceId} className="m3-between">
                    <div className="m3-row m3-gap-1-5">
                      <span className="m3-body-xs m3-strong">{failure.sourceId}</span>
                      <span className="m3-tag m3-tag-tonal m3-tag-error m3-tag-xs">
                        <span className="m3-tag-label">{failureCategoryLabels[failure.category]}</span>
                      </span>
                    </div>
                    {failure.reason && (
                      <span className="m3-body-xs m3-muted m3-truncate">{failure.reason}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </details>
        </div>
      )}

      {search.message && (
        <div className="m3-card m3-alert-card m3-alert-error">
          <div role="alert" className="m3-alert">
            <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
            <div className="m3-alert-body">
              <div className="m3-alert-content">{search.message}</div>
            </div>
          </div>
        </div>
      )}

      {groups.length > 0 && (
        <div className="m3-stack m3-gap-3-5">
          <div className="m3-surface-box" aria-label={t('library.filterResults', '筛选搜索结果')}>
            <div className="m3-row-wrap m3-gap-2-5">
              <M3eTextField
                type="text"
                value={search.filters.query}
                placeholder={t('library.filterPlaceholder', '筛选结果')}
                clearable
                onInput={event => {
                  const value = (event.currentTarget as M3eTextFieldElement).value
                  search.setFilters(current => ({ ...current, query: value }))
                }}
                className="m3-text-field"
                style={Object.assign({ width: '100%' } as CSSProperties, {
                  flex: '1 1 180px',
                  minWidth: 160,
                })}
              >
                <span slot="prefix" className="m3-field-prefix-icon">
                  {<Icon name="search" size={16} />}
                </span>
              </M3eTextField>
              <M3eDropdown
                value={search.filters.sortMode}
                aria-label={t('library.sortLabel', '排序')}
                className="m3-select-inner"
                style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
                  width: 140,
                })}
                onChange={e => {
                  const value = (e.currentTarget as M3eDropdownElement).value
                  const nextValue = typeof value === 'string' ? value : ''
                  if (nextValue !== search.filters.sortMode) {
                    search.setFilters(current => ({
                      ...current,
                      sortMode: (nextValue as SortMode) || 'smart',
                    }))
                  }
                }}
              >
                {(
                  [
                    { value: 'smart', label: t('library.sortSmart', '智能排序') },
                    { value: 'sources', label: t('library.sortSources', '书源最多') },
                    { value: 'exact', label: t('library.sortExact', '精准优先') },
                    { value: 'name', label: t('library.sortName', '书名 A-Z') },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
              <M3eDropdown
                value={String(search.filters.minimumSources)}
                aria-label={t('header.sources', '书源')}
                className="m3-select-inner"
                style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
                  width: 132,
                })}
                onChange={e => {
                  const value = (e.currentTarget as M3eDropdownElement).value
                  const nextValue = typeof value === 'string' ? value : ''
                  if (nextValue !== String(search.filters.minimumSources)) {
                    search.setFilters(current => ({
                      ...current,
                      minimumSources: Number(nextValue || 1) as SearchFilters['minimumSources'],
                    }))
                  }
                }}
              >
                {(
                  [
                    { value: '1', label: t('common.all', '全部书源数') },
                    { value: '2', label: t('library.minSources2', '≥ 2 源') },
                    { value: '3', label: t('library.minSources3', '≥ 3 源') },
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
              <label className="m3-control-label">
                <M3eCheckbox
                  checked={search.filters.withIntro}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={e => {
                    if (e.defaultPrevented) return
                    search.setFilters(current => ({ ...current, withIntro: !search.filters.withIntro }))
                  }}
                />
                <span>{t('library.withIntro', '有简介')}</span>
              </label>
              <label className="m3-control-label">
                <M3eCheckbox
                  checked={search.filters.withCover}
                  onBeforeInput={e => e.preventDefault()}
                  onClick={e => {
                    if (e.defaultPrevented) return
                    search.setFilters(current => ({ ...current, withCover: !search.filters.withCover }))
                  }}
                />
                <span>{t('library.withCover', '有封面')}</span>
              </label>
              {hasFilters && (
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    search.setFilters({
                      query: '',
                      minimumSources: 1,
                      withIntro: false,
                      withCover: false,
                      sortMode: 'smart',
                    })
                  }}
                >
                  重置
                </M3eButton>
              )}
            </div>
          </div>

          <div className="m3-between">
            <span className="m3-body-sm m3-muted">
              {visibleGroups.length}
              {hasFilters ? ` / ${groups.length}` : ''} 本
            </span>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 310px), 1fr))',
              gap: 12,
            }}
          >
            {visibleGroups.map(group => {
              const isExact = isExactMatch(group, search.keyword)
              const isPopular = isPopularMatch(group)
              const coverUrl = group.sources.find(source => source.coverUrl?.trim())?.coverUrl
              const kind = group.sources.find(source => source.kind?.trim())?.kind
              const wordCount = group.sources.find(source => source.wordCount?.trim())?.wordCount
              const lastChapter = group.sources.find(source => source.lastChapter?.trim())?.lastChapter

              return (
                <M3eCard
                  key={group.key}
                  variant="outlined"
                  actionable={!search.detailLoading}
                  className="m3-card m3-card-outlined"
                  style={
                    {
                      '--legado-card-padding': '12px',
                      '--legado-card-border-color': isExact ? 'var(--md-sys-color-primary)' : undefined,
                      '--m3e-outlined-card-outline-color': isExact
                        ? 'var(--md-sys-color-primary)'
                        : undefined,
                    } as CSSProperties
                  }
                  onClick={e => {
                    const path = e.composedPath ? e.composedPath() : [e.target]
                    for (const n of path) {
                      if (n === e.currentTarget) break
                      if (n instanceof HTMLElement) {
                        if (
                          n.closest(
                            'm3e-button, m3e-icon-button, m3e-switch, m3e-checkbox, m3e-dropdown, m3e-menu, m3e-slider, m3e-filter-chip, m3e-assist-chip',
                          ) ||
                          n.tagName === 'BUTTON' ||
                          n.tagName === 'INPUT' ||
                          (n.tagName === 'A' && n.getAttribute('href'))
                        )
                          return
                      }
                    }
                    if (!search.detailLoading) void search.openGroup(group)
                  }}
                >
                  <div className="m3-card-body">
                    <div className="m3-row" style={{ alignItems: 'flex-start', gap: 12 }}>
                      <div style={{ width: 64 }} className="legado-cover-frame">
                        <BookCover coverUrl={coverUrl} name={group.name} />
                      </div>
                      <div className="m3-stack" style={{ flex: 1, gap: 5 }}>
                        <div className="m3-row m3-gap-1-5">
                          <span className="m3-title-sm m3-truncate m3-flex-1">
                            <HighlightText text={group.name} keyword={search.keyword} />
                          </span>
                          {isExact && (
                            <span className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs">
                              <span className="m3-tag-label">精准</span>
                            </span>
                          )}
                          {isPopular && (
                            <span className="m3-tag m3-tag-tonal m3-tag-warning m3-tag-xs">
                              <span className="m3-tag-label">{group.sources.length} 源</span>
                            </span>
                          )}
                        </div>
                        <span className="m3-body-xs m3-muted m3-truncate">
                          <HighlightText
                            text={group.author || t('common.unknownAuthor', '未知作者')}
                            keyword={search.keyword}
                          />
                          {!isPopular && ` · ${group.sources.length} 源`}
                        </span>
                        {(kind || wordCount) && (
                          <div className="m3-row-wrap m3-gap-1">
                            {kind && (
                              <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                <span className="m3-tag-label">{kind}</span>
                              </span>
                            )}
                            {wordCount && (
                              <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                <span className="m3-tag-label">{wordCount}</span>
                              </span>
                            )}
                          </div>
                        )}
                        {lastChapter && (
                          <span className="m3-body-xs m3-muted m3-truncate">{lastChapter}</span>
                        )}
                      </div>
                    </div>
                  </div>
                </M3eCard>
              )
            })}
          </div>

          {visibleGroups.length === 0 && (
            <M3eCard variant="filled" className="m3-card m3-empty-card">
              <div className="m3-card-body m3-empty-card-body">
                <div className="m3-empty">
                  <div className="m3-empty-icon">{<Icon name="search" size={20} />}</div>
                  <div className="m3-empty-title">{t('library.filterEmpty', '无匹配结果')}</div>
                </div>
              </div>
            </M3eCard>
          )}

          <div className="m3-row" style={{ justifyContent: 'center', paddingTop: 4 }}>
            <M3eButton
              variant="outlined"
              size="small"
              type="button"
              loading={search.nextPageLoading}
              disabled={search.loading}
              data-tone="neutral"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || search.loading || search.nextPageLoading) return
                search.loadMore?.()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {search.nextPageLoading
                ? t('library.loadingNextPage', '加载中…')
                : t('library.nextSearchPage', {
                    page: search.page + 1,
                    defaultValue: `加载第 ${search.page + 1} 页`,
                  })}
            </M3eButton>
          </div>
        </div>
      )}

      {search.openBook && (
        <BookDetailModal
          book={search.openBook}
          choices={search.choices}
          source={sources.find(source => source.id === search.openBook?.details.sourceId)}
          loading={search.detailLoading}
          error={search.detailError}
          onChooseSource={choice => {
            if (!search.detailLoading) void search.chooseSource(choice)
          }}
          onRead={selectedBook => {
            search.setOpenBook(null)
            onRead(selectedBook)
          }}
          onOpenShelf={() => {
            search.setOpenBook(null)
            onOpenShelf()
          }}
          onClose={() => search.setOpenBook(null)}
        />
      )}
    </div>
  )
}
