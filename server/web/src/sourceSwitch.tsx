import { M3eIcon } from '@m3e/react/icon'
import { M3eBadge } from '@m3e/react/badge'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eCheckbox } from '@m3e/react/checkbox'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { useTranslation } from 'react-i18next'
import { api, BookDetails, Chapter, SearchResult, SearchStreamEvent, streamSearch } from './api'
import './icons'
import { isSourceSwitchBookMatch } from './searchFilters'
import { matchBestChapter } from './sourceSwitchRemap'
import { toast } from './Toast'

export type SourceCandidate = {
  result: SearchResult
  isKnownAlternate?: boolean
  isCurrent?: boolean
  status: 'idle' | 'loading' | 'loaded' | 'error'
  arrivalIndex: number
  details?: BookDetails
  detailsLoaded?: boolean
  latestChapter?: string
  totalChapters?: number
  matchedChapterIndex?: number
  matchedChapterTitle?: string
  chapters?: Chapter[]
  wordCount?: number
  wordCountText?: string
  wordCountChapterIndex?: number
  respondTimeMs?: number
  enrichmentKey?: string
  error?: string
}

export type SourceSwitchOptions = {
  checkAuthor: boolean
  loadInfo: boolean
  loadToc: boolean
  loadWordCount: boolean
}

const SOURCE_SWITCH_OPTIONS_STORAGE_KEY = 'legado-source-switch-options-v1'
const SOURCE_SWITCH_HYDRATION_CONCURRENCY = 9

const defaultSourceSwitchOptions: SourceSwitchOptions = {
  checkAuthor: false,
  loadInfo: false,
  loadToc: false,
  loadWordCount: false,
}

function readSourceSwitchOptions(): SourceSwitchOptions {
  if (typeof localStorage === 'undefined') return { ...defaultSourceSwitchOptions }
  try {
    const stored = JSON.parse(localStorage.getItem(SOURCE_SWITCH_OPTIONS_STORAGE_KEY) || '{}') as Partial<SourceSwitchOptions>
    return {
      checkAuthor: stored.checkAuthor === true,
      loadInfo: stored.loadInfo === true,
      loadToc: stored.loadToc === true,
      loadWordCount: stored.loadWordCount === true,
    }
  } catch {
    return { ...defaultSourceSwitchOptions }
  }
}

function sourceSwitchEnrichmentKey(options: SourceSwitchOptions): string {
  const effectiveLoadToc = options.loadToc || options.loadWordCount
  return `info:${options.loadInfo || effectiveLoadToc ? 1 : 0};toc:${effectiveLoadToc ? 1 : 0};words:${options.loadWordCount ? 1 : 0}`
}

export type SourceSwitchModalProps = {
  bookName: string
  author?: string
  currentSourceId: string
  currentBookUrl: string
  currentChapterTitle?: string
  currentChapterIndex?: number
  knownAlternateSources?: SearchResult[]
  onSwitch: (chosen: { result: SearchResult; chapters: Chapter[]; targetChapterIndex: number }) => Promise<void>
  onClose: () => void
}

export function SourceSwitchModal({
  bookName,
  author,
  currentSourceId,
  currentBookUrl,
  currentChapterTitle,
  currentChapterIndex,
  knownAlternateSources = [],
  onSwitch,
  onClose,
}: SourceSwitchModalProps) {
  const { t } = useTranslation()
  const [candidates, setCandidates] = useState<SourceCandidate[]>([])
  const [searchProgress, setSearchProgress] = useState<SearchStreamEvent | null>(null)
  const [searching, setSearching] = useState(true)
  const [switchingSourceId, setSwitchingSourceId] = useState<string | null>(null)
  const [options, setOptions] = useState<SourceSwitchOptions>(readSourceSwitchOptions)

  const socketRef = useRef<WebSocket | null>(null)
  const hydratingRef = useRef<Set<string>>(new Set())
  const activeHydrationsRef = useRef(0)
  const mountedRef = useRef(true)
  const hydrationAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    mountedRef.current = true
    hydrationAbortRef.current = controller
    return () => {
      mountedRef.current = false
      controller.abort()
      hydrationAbortRef.current = null
    }
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem(SOURCE_SWITCH_OPTIONS_STORAGE_KEY, JSON.stringify(options))
    } catch {
      // ignore storage errors
    }
  }, [options])

  const consumeOptionChange = (key: keyof SourceSwitchOptions, checked: boolean) => {
    setOptions(previous => ({ ...previous, [key]: checked }))
  }

  const hydrateCandidate = useCallback(async (
    candidate: SourceCandidate,
    requestedOptions: SourceSwitchOptions,
  ) => {
    const effectiveLoadToc = requestedOptions.loadToc || requestedOptions.loadWordCount
    const needDetails = requestedOptions.loadInfo || effectiveLoadToc
    if (!needDetails) return
    const signal = hydrationAbortRef.current?.signal
    if (!mountedRef.current || signal?.aborted) return

    const key = `${candidate.result.sourceId}\u0000${candidate.result.bookUrl}`
    const enrichmentKey = sourceSwitchEnrichmentKey(requestedOptions)
    if (candidate.enrichmentKey === enrichmentKey || hydratingRef.current.has(key)) return
    hydratingRef.current.add(key)

    setCandidates(prev =>
      prev.map(c =>
        c.result.sourceId === candidate.result.sourceId && c.result.bookUrl === candidate.result.bookUrl
          ? { ...c, status: effectiveLoadToc ? 'loading' : c.status, enrichmentKey, error: undefined }
          : c,
      ),
    )

    try {
      const details = candidate.details || await api.details(candidate.result.sourceId, candidate.result.bookUrl, {
        name: candidate.result.name,
        author: candidate.result.author,
        tocUrl: candidate.result.tocUrl,
        bookKind: candidate.result.bookKind,
        variables: candidate.result.variables,
      }, signal)
      if (!mountedRef.current || signal?.aborted) return

      let chapters = candidate.chapters
      if (effectiveLoadToc && !chapters) {
        chapters = await api.chapters(candidate.result.sourceId, candidate.result.bookUrl, details.tocUrl, {
          name: details.name,
          author: details.author,
          tocUrl: details.tocUrl,
          bookKind: details.bookKind || candidate.result.bookKind,
          variables: details.variables,
        }, signal)
        if (!mountedRef.current || signal?.aborted) return
      }

      const best = chapters ? matchBestChapter(chapters, currentChapterTitle, currentChapterIndex) : undefined
      let wordCount: number | undefined
      let wordCountText: string | undefined
      let wordCountChapterIndex: number | undefined
      let respondTimeMs: number | undefined

      if (requestedOptions.loadWordCount && chapters && chapters.length > 0) {
        wordCountChapterIndex = currentChapterIndex === undefined ? chapters.length - 1 : best?.index ?? 0
        const wordChapter = chapters[wordCountChapterIndex]
        const startedAt = performance.now()
        let wordTitle = wordChapter.title.trim()
        if (wordTitle.length > 20) wordTitle = `${wordTitle.slice(0, 20)}…`
        try {
          if (!wordChapter.url) throw new Error(t('source.chapterUrlMissing', '章节地址为空'))
          const preview = await api.contentPreview(
            candidate.result.sourceId,
            wordChapter.url,
            candidate.result.bookUrl,
            {
              name: details.name,
              author: details.author,
              tocUrl: details.tocUrl,
              bookKind: details.bookKind || candidate.result.bookKind,
              variables: details.variables,
            },
            signal,
          )
          if (!mountedRef.current || signal?.aborted) return
          wordCount = preview.content.length
          wordCountText = `[${wordCountChapterIndex + 1}] ${wordTitle}\n${t('source.wordCountLabel', '字数')}：${wordCount}`
        } catch (err) {
          if (!mountedRef.current || signal?.aborted) return
          wordCount = -1
          const reason = err instanceof Error ? err.message : t('common.unknownReason', '未知原因')
          wordCountText = `[${wordCountChapterIndex + 1}] ${wordTitle}\n${t('source.wordCountFailed', '获取字数失败')}：${reason}`
        }
        respondTimeMs = Math.max(0, Math.round(performance.now() - startedAt))
      }

      if (!mountedRef.current || signal?.aborted) return
      setCandidates(prev =>
        prev.map(c =>
          c.result.sourceId === candidate.result.sourceId && c.result.bookUrl === candidate.result.bookUrl
            ? {
                ...c,
                status: effectiveLoadToc ? 'loaded' : 'idle',
                chapters,
                details,
                detailsLoaded: true,
                totalChapters: chapters?.length,
                latestChapter: chapters?.at(-1)?.title || details.lastChapter || candidate.result.lastChapter,
                matchedChapterIndex: best?.index,
                matchedChapterTitle: best?.title,
                wordCount,
                wordCountText,
                wordCountChapterIndex,
                respondTimeMs,
                enrichmentKey,
              }
            : c,
        ),
      )
    } catch (err) {
      if (!mountedRef.current || signal?.aborted) return
      const errorMsg = err instanceof Error
        ? err.message
        : requestedOptions.loadInfo
          ? t('source.unableToLoadDetails', '无法加载详情')
          : t('source.unableToGetToc', '无法获取目录')
      setCandidates(prev =>
        prev.map(c =>
          c.result.sourceId === candidate.result.sourceId && c.result.bookUrl === candidate.result.bookUrl
            ? { ...c, status: 'error', enrichmentKey, error: errorMsg }
            : c,
        ),
      )
    } finally {
      hydratingRef.current.delete(key)
    }
  }, [currentChapterIndex, currentChapterTitle, t])

  useEffect(() => {
    const initialList: SourceCandidate[] = [{
      result: { sourceId: currentSourceId, bookUrl: currentBookUrl, name: bookName, author },
      isCurrent: true,
      status: 'idle',
      arrivalIndex: 0,
    }]

    for (const alt of knownAlternateSources) {
      if (alt.sourceId === currentSourceId && alt.bookUrl === currentBookUrl) continue
      initialList.push({
        result: alt,
        isKnownAlternate: true,
        status: 'idle',
        arrivalIndex: initialList.length,
      })
    }

    setCandidates(initialList)
  }, [author, bookName, currentBookUrl, currentSourceId, knownAlternateSources])

  useEffect(() => {
    let cancelled = false
    setSearching(true)

    const socket = streamSearch(
      bookName,
      undefined,
      event => {
        if (cancelled) return
        if (event.type === 'start' || event.type === 'progress' || event.type === 'done') {
          setSearchProgress(event)
        }
        if (event.type === 'results' && event.results.length > 0) {
          setCandidates(prev => {
            const existingKeys = new Set(prev.map(c => `${c.result.sourceId}\u0000${c.result.bookUrl}`))
            const newCandidates: SourceCandidate[] = []
            const firstArrivalIndex = prev.length

            for (const r of event.results) {
              const key = `${r.sourceId}\u0000${r.bookUrl}`
              if (!existingKeys.has(key) && isSourceSwitchBookMatch(r.name, bookName, r.author, author, false)) {
                existingKeys.add(key)
                newCandidates.push({
                  result: r,
                  status: 'idle',
                  arrivalIndex: firstArrivalIndex + newCandidates.length,
                })
              }
            }

            return newCandidates.length > 0 ? [...prev, ...newCandidates] : prev
          })
        }
        if (event.type === 'done' || event.type === 'error') {
          setSearching(false)
        }
      },
      () => { if (!cancelled) setSearching(false) },
      () => { if (!cancelled) setSearching(false) },
    )

    socketRef.current = socket

    return () => {
      cancelled = true
      socketRef.current?.close()
      socketRef.current = null
    }
  }, [author, bookName])

  useEffect(() => {
    const requestedOptions = options
    const needsHydration = requestedOptions.loadInfo || requestedOptions.loadToc || requestedOptions.loadWordCount
    if (!needsHydration) return
    const enrichmentKey = sourceSwitchEnrichmentKey(requestedOptions)
    let availableSlots = Math.max(0, SOURCE_SWITCH_HYDRATION_CONCURRENCY - activeHydrationsRef.current)
    for (const candidate of candidates) {
      if (availableSlots <= 0) break
      if (candidate.isCurrent || candidate.enrichmentKey === enrichmentKey) continue
      if (!isSourceSwitchBookMatch(candidate.result.name, bookName, candidate.result.author, author, requestedOptions.checkAuthor)) continue
      activeHydrationsRef.current += 1
      availableSlots -= 1
      void hydrateCandidate(candidate, requestedOptions).finally(() => {
        activeHydrationsRef.current = Math.max(0, activeHydrationsRef.current - 1)
      })
    }
  }, [author, bookName, candidates, hydrateCandidate, options])

  const handleSelect = async (candidate: SourceCandidate) => {
    if (candidate.isCurrent) {
      toast.info(t('source.alreadyCurrentSource', '当前已是该书源'))
      return
    }

    setSwitchingSourceId(candidate.result.sourceId)

    try {
      let details = candidate.details
      let chapters = candidate.chapters
      let targetIndex = candidate.matchedChapterIndex ?? 0

      if (!details) {
        details = await api.details(candidate.result.sourceId, candidate.result.bookUrl, {
          name: candidate.result.name,
          author: candidate.result.author,
          tocUrl: candidate.result.tocUrl,
          bookKind: candidate.result.bookKind,
          variables: candidate.result.variables,
        })
      }
      if (!chapters) {
        chapters = await api.chapters(candidate.result.sourceId, candidate.result.bookUrl, details.tocUrl, {
          name: details.name,
          author: details.author,
          tocUrl: details.tocUrl,
          bookKind: details.bookKind || candidate.result.bookKind,
          variables: details.variables,
        })
        const best = matchBestChapter(chapters, currentChapterTitle, currentChapterIndex)
        targetIndex = best.index
      }

      await onSwitch({ result: candidate.result, chapters, targetChapterIndex: targetIndex })

      const targetTitle = chapters[targetIndex]?.title || t('reader.chapterIndex', { count: targetIndex + 1, defaultValue: `第 ${targetIndex + 1} 章` })
      toast.success(t('source.switchSourceSuccess', { source: candidate.result.sourceId, title: targetTitle, defaultValue: `已切换至【${candidate.result.sourceId}】，定位至：${targetTitle}` }))
      if (mountedRef.current) onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('source.switchSourceFailed', '切换书源失败'))
    } finally {
      if (mountedRef.current) setSwitchingSourceId(null)
    }
  }

  const visibleCandidates = useMemo(
    () => candidates.filter(candidate =>
      candidate.isCurrent ||
      isSourceSwitchBookMatch(candidate.result.name, bookName, candidate.result.author, author, options.checkAuthor),
    ),
    [author, bookName, candidates, options.checkAuthor],
  )

  const sortedCandidates = useMemo(() => {
    return [...visibleCandidates].sort((a, b) => {
      if (options.loadWordCount) {
        const aUseful = (a.wordCount ?? -1) > 1000 ? 1 : 0
        const bUseful = (b.wordCount ?? -1) > 1000 ? 1 : 0
        if (aUseful !== bUseful) return bUseful - aUseful
        const chapterDiff = (b.wordCountChapterIndex ?? -1) - (a.wordCountChapterIndex ?? -1)
        if (chapterDiff !== 0) return chapterDiff
        const wordCountDiff = (b.wordCount ?? -1) - (a.wordCount ?? -1)
        if (wordCountDiff !== 0) return wordCountDiff
      }
      return a.arrivalIndex - b.arrivalIndex
    })
  }, [options.loadWordCount, visibleCandidates])

  const progressPercent = searchProgress?.totalSources
    ? Math.round((searchProgress.completedSources / searchProgress.totalSources) * 100)
    : 0

  const optionItems: Array<{ key: keyof SourceSwitchOptions; label: string }> = [
    { key: 'checkAuthor', label: t('source.changeSourceCheckAuthor', '校验作者') },
    { key: 'loadInfo', label: t('source.changeSourceLoadInfo', '加载详情页') },
    { key: 'loadToc', label: t('source.changeSourceLoadToc', '加载目录') },
    { key: 'loadWordCount', label: t('source.changeSourceLoadWordCount', '加载字数') },
  ]

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between">
            <div className="m3-stack m3-gap-0-5">
              <span className="m3-truncate">
                {t('source.switchSourceTitle', '切换书源')} · {bookName}
              </span>
              <span className="m3-body-xs m3-muted m3-truncate">
                {author || t('library.unknownAuthor', '未知作者')} · {currentSourceId}
              </span>
            </div>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              aria-label={t('common.close', '关闭')}
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              <M3eIcon variant="rounded" name="close" />
            </M3eIconButton>
          </div>
        }
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          <M3eCard variant="outlined" className="m3-card">
            <div slot="content">
              <div className="m3-row-wrap m3-gap-3-5">
                {optionItems.map(item => (
                  <label key={item.key} className="m3-control-label">
                    <M3eCheckbox
                      checked={options[item.key]}
                      onBeforeInput={e => e.preventDefault()}
                      onClick={e => {
                        if (e.defaultPrevented) return
                        consumeOptionChange(item.key, !options[item.key])
                      }}
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            </div>
          </M3eCard>

          <M3eCard variant="outlined" className="m3-card">
            <div slot="content" className="m3-stack m3-gap-2">
              <div className="m3-between">
                <span className="m3-body-sm m3-medium">
                  {searching
                    ? `检索中 · ${visibleCandidates.length} 源`
                    : `共 ${visibleCandidates.length} 个书源`}
                </span>
                {searchProgress && (
                  <span className="m3-body-xs m3-muted">
                    {searchProgress.completedSources}/{searchProgress.totalSources}
                  </span>
                )}
              </div>
              {searching && (
                <M3eLinearProgressIndicator
                  variant="wavy"
                  mode="determinate"
                  value={Math.max(5, progressPercent)}
                  max={100}
                  style={{ width: '100%' }}
                />
              )}
            </div>
          </M3eCard>

          <div className="m3-stack" style={{ gap: 8, maxHeight: '48vh', overflowY: 'auto' }}>
            {sortedCandidates.map(c => {
              const isSwitching = switchingSourceId === c.result.sourceId
              const isLoading = c.status === 'loading'
              const isError = c.status === 'error'
              const isCurrent = c.isCurrent

              let metaText = ''
              if (isLoading) {
                metaText = t('source.extractingTocAndChapters', '加载目录中…')
              } else if (isError) {
                metaText = c.error || t('source.unableToGetToc', '获取目录失败')
              } else if (c.status === 'loaded') {
                metaText = `${c.totalChapters ?? 0} 章${c.latestChapter ? ` · ${c.latestChapter}` : ''}`
              } else if (c.detailsLoaded) {
                metaText = c.latestChapter || c.result.lastChapter || ''
              } else if (c.result.lastChapter) {
                metaText = c.result.lastChapter
              }

              return (
                <M3eCard
                  key={`${c.result.sourceId}-${c.result.bookUrl}`}
                  variant={isCurrent ? 'outlined' : 'outlined'}
                  className={[
                    'm3-card',
                    'm3-card-' + (isCurrent ? 'outlined' : 'outlined'),
                    isCurrent && 'm3-card-selected',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={
                    {
                      '--legado-card-border-color':
                        !isCurrent && isError ? 'var(--md-sys-color-error)' : undefined,
                      '--m3e-outlined-card-outline-color':
                        !isCurrent && isError ? 'var(--md-sys-color-error)' : undefined,
                    } as CSSProperties
                  }
                >
                  <div slot="content" className="m3-card-body">
                    <div className="m3-between">
                      <div className="m3-stack m3-flex-1 m3-gap-1">
                        <div className="m3-row-wrap m3-gap-1-5">
                          <span className="m3-title-sm m3-truncate">{c.result.sourceId}</span>
                          {isCurrent && (
                            <M3eBadge className="m3-tag m3-tag-filled m3-tag-primary">{t('source.currentSourceBadge', '当前')}</M3eBadge>
                          )}
                          {c.isKnownAlternate && !isCurrent && (
                            <M3eBadge className="m3-tag m3-tag-tonal m3-tag-warning">{t('source.candidateBadge', '备选')}</M3eBadge>
                          )}
                        </div>
                        {metaText && (
                          <span
                            className="m3-body-xs m3-truncate"
                            style={{
                              color: isError
                                ? 'var(--md-sys-color-error)'
                                : 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {metaText}
                          </span>
                        )}
                        {c.matchedChapterTitle && !isCurrent && (
                          <span
                            className="m3-body-xs m3-truncate"
                            style={{ color: 'var(--md-sys-color-primary)' }}
                          >
                            第 {(c.matchedChapterIndex ?? 0) + 1} 章 · {c.matchedChapterTitle}
                          </span>
                        )}
                        {c.wordCountText && !isCurrent && (
                          <span className="m3-body-xs m3-muted" style={{ whiteSpace: 'pre-line' }}>
                            {c.wordCountText}
                            {c.respondTimeMs !== undefined && ` · ${(c.respondTimeMs / 1000).toFixed(1)}s`}
                          </span>
                        )}
                      </div>

                      {isCurrent ? (
                        <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">{t('source.inUse', '当前')}</M3eBadge>
                      ) : (
                        <M3eButton
                          variant="filled"
                          size="extra-small"
                          type="button"
                          loading={isSwitching}
                          disabled={isLoading || switchingSourceId !== null}
                          className="m3-btn m3-btn-xs"
                          style={{ flexShrink: 0 }}
                          onClick={e => {
                            if (e.defaultPrevented || isLoading || switchingSourceId !== null || isSwitching)
                              return
                            void handleSelect(c)
                          }}
                        >
                          <M3eLoadingIndicator slot="loading-indicator" />
                          {isSwitching
                            ? t('source.switching', '切换中…')
                            : isLoading
                              ? t('common.loading', '加载中…')
                              : t('source.switch', '切换')}
                        </M3eButton>
                      )}
                    </div>
                  </div>
                </M3eCard>
              )
            })}

            {sortedCandidates.length === 0 && !searching && (
              <M3eCard variant="filled" className="m3-card m3-empty-card">
                <div slot="content" className="m3-card-body m3-empty-card-body">
                  <div className="m3-empty">
                    <div className="m3-empty-icon">{<M3eIcon variant="rounded" name="menu_book" />}</div>
                    <div className="m3-empty-title">
                      {t('source.noMatchingBookFound', {
                        bookName,
                        defaultValue: `未在其他书源中发现匹配的《${bookName}》`,
                      })}
                    </div>
                  </div>
                </div>
              </M3eCard>
            )}
          </div>
        </div>
      </div>
    </M3eDialog>
  )
}
