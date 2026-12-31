import { type SubmitEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDivider } from '@m3e/react/divider'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eLinearProgressIndicator } from '@m3e/react/progress-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import {
  api,
  BookDetails,
  BookGroup,
  BookshelfItem,
  SearchResult,
  SearchStreamEvent,
  SourceSummary,
  streamSearch,
} from '../../api'
import { M3eDropdown, type M3eDropdownElement } from '../../Dropdown'
import { confirmDialog } from '../../ConfirmDialog'
import { BookCover } from '../../BookCover'
import { CacheConcurrencyDialog } from '../../CacheConcurrencyDialog'
import { decodeDropdownValue, encodeDropdownValue } from '../../dropdownValue'
import { Icon } from '../../icons'
import { parseBookVariables, readCustomVariable } from '../../lib/bookVariables'
import {
  canToggleDeliveryMode,
  defaultDeliveryMode,
  formatFileSize,
  isFixedLayoutExt,
  isLocalBook,
  type LocalDeliveryMode,
  normalizeLocalExt,
} from '../../localBook'
import { cleanAuthor, cleanTitle } from '../../searchFilters'
import { ClearCacheScope } from '../../shelfClearCache'
import { sanitizeImageUrl } from '../../sourceImport'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

export function BookInfoEditModal({
  item,
  groups,
  onSaved,
  onClose,
}: {
  item: BookshelfItem
  groups: BookGroup[]
  onSaved: (updated: BookshelfItem) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState(item.name)
  const [author, setAuthor] = useState(item.author || '')
  const [groupName, setGroupName] = useState<string | undefined>(item.groupName)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [uploadedCoverKey, setUploadedCoverKey] = useState<string | null>(null)
  const [uploadingCover, setUploadingCover] = useState(false)
  const [alternateSources, setAlternateSources] = useState<SearchResult[]>(item.alternateSources || [])
  const [customVariable, setCustomVariable] = useState(() => readCustomVariable(item.variable))
  const localItem = isLocalBook(item)
  const localExt = normalizeLocalExt(item.localFileExt)
  const canSwitchDelivery = localItem && (localExt === null || canToggleDeliveryMode(localExt))
  const initialDeliveryMode: LocalDeliveryMode = item.localDeliveryMode === 'parsed_epub'
    ? 'parsed_epub'
    : item.localDeliveryMode === 'raw_file'
      ? 'raw_file'
      : localExt === null
        ? 'raw_file'
        : defaultDeliveryMode(localExt)
  const [localDeliveryMode, setLocalDeliveryMode] = useState<LocalDeliveryMode>(initialDeliveryMode)
  const [deliveryModeDirty, setDeliveryModeDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchKeyword, setSearchKeyword] = useState(item.name)
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [searchProgress, setSearchProgress] = useState<SearchStreamEvent | null>(null)
  const [searchError, setSearchError] = useState('')
  const searchSocketRef = useRef<WebSocket | null>(null)

  const stopSearch = useCallback(() => {
    if (searchSocketRef.current) {
      searchSocketRef.current.close()
      searchSocketRef.current = null
    }
    setSearching(false)
  }, [])

  useEffect(() => {
    return () => {
      if (searchSocketRef.current) {
        searchSocketRef.current.close()
        searchSocketRef.current = null
      }
    }
  }, [])

  const handleStartSearch = useCallback((overrideKeyword?: string) => {
    const kw = (overrideKeyword ?? searchKeyword).trim()
    if (!kw) {
      setSearchError(t('library.inputKeyword', '请输入搜索关键词'))
      return
    }

    stopSearch()
    setSearching(true)
    setSearchError('')
    setSearchResults([])
    setSearchProgress(null)

    const socket = streamSearch(
      kw,
      undefined,
      event => {
        if (event.type === 'start' || event.type === 'progress' || event.type === 'done') {
          setSearchProgress(event)
        }
        if (event.type === 'results' && event.results.length > 0) {
          setSearchResults(prev => {
            const existingKeys = new Set(prev.map(r => `${r.sourceId}\u0000${r.bookUrl}`))
            const fresh = event.results.filter(r => !existingKeys.has(`${r.sourceId}\u0000${r.bookUrl}`))
            return fresh.length > 0 ? [...prev, ...fresh] : prev
          })
        }
        if (event.type === 'done') setSearching(false)
      },
      err => {
        setSearchError(err)
        setSearching(false)
      },
      () => setSearching(false),
    )
    searchSocketRef.current = socket
  }, [searchKeyword, stopSearch, t])

  const handleApplyCandidate = useCallback((candidate: SearchResult) => {
    if (candidate.author) setAuthor(candidate.author)
    if (candidate.coverUrl) {
      setUploadedCoverKey(null)
      setCoverUrl(candidate.coverUrl)
    }
    setAlternateSources(prev => {
      const existing = new Set(prev.map(s => `${s.sourceId}\u0000${s.bookUrl}`))
      const toAdd: SearchResult[] = []
      const candKey = `${candidate.sourceId}\u0000${candidate.bookUrl}`
      if (!existing.has(candKey)) {
        toAdd.push(candidate)
        existing.add(candKey)
      }
      for (const r of searchResults) {
        const k = `${r.sourceId}\u0000${r.bookUrl}`
        if (!existing.has(k)) {
          toAdd.push(r)
          existing.add(k)
        }
      }
      return [...toAdd, ...prev]
    })
    toast.success(t('shelf.appliedCandidateInfo', '已应用来自【{{source}}】的书籍信息', { source: candidate.sourceId }))
  }, [searchResults, t])

  const candidateCovers = useMemo(() => {
    const map = new Map<string, { sourceId: string; coverUrl: string }>()
    for (const alt of alternateSources) {
      const url = sanitizeImageUrl(alt.coverUrl)
      if (url && !map.has(url)) map.set(url, { sourceId: alt.sourceId, coverUrl: url })
    }
    return Array.from(map.values())
  }, [alternateSources])

  const previewSrc = useMemo(() => {
    if (uploadedCoverKey) return api.cover(uploadedCoverKey)
    if (coverUrl === '') return null
    if (coverUrl) return sanitizeImageUrl(coverUrl)
    if (item.coverKey) return api.cover(item.coverKey)
    return null
  }, [uploadedCoverKey, coverUrl, item.coverKey])

  const handleUploadCover = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const validExtensions = /\.(jpe?g|png|webp|gif|bmp)$/i
    if ((!file.type.startsWith('image/') && !validExtensions.test(file.name)) || file.size > 5 * 1024 * 1024) {
      toast.error(t('shelf.coverFileLimitHint', '支持 JPG、PNG、WebP、GIF、BMP 格式，最大 5MB'))
      if (fileInputRef.current) fileInputRef.current.value = ''
      return
    }
    setUploadingCover(true)
    try {
      const res = await api.uploadCover(file)
      setUploadedCoverKey(res.coverKey)
      setCoverUrl(null)
      toast.success(t('shelf.coverUploadSuccess', '封面上传成功'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shelf.uploadCoverFailed', '上传封面失败'))
    } finally {
      setUploadingCover(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleSave = async () => {
    if (saving) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError(t('shelf.bookTitleEmptyError', '书名不能为空'))
      return
    }
    setSaving(true)
    setError('')
    try {
      const externalCover = coverUrl && !coverUrl.startsWith('/api/covers/') ? coverUrl : undefined
      const coverUrlField = uploadedCoverKey ? undefined : coverUrl === null ? undefined : coverUrl === '' ? '' : externalCover
      const coverKeyField = uploadedCoverKey || (coverUrl === '' ? '' : undefined)
      const updated = await api.updateBookshelfInfo({
        sourceId: item.sourceId,
        bookUrl: item.bookUrl,
        name: trimmedName,
        author: author.trim() || undefined,
        coverUrl: coverUrlField,
        coverKey: coverKeyField,
        groupName: groupName || undefined,
        alternateSources,
        customVariable,
        ...(canSwitchDelivery && deliveryModeDirty ? { localDeliveryMode } : null),
      })
      toast.success(t('shelf.bookInfoUpdated', '《{{name}}》信息已更新', { name: updated.name }))
      onSaved(updated)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('shelf.bookInfoUpdateFailed', '更新书籍信息失败'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between">
            <span>{t('shelf.editBookInfo', '编辑书籍信息')}</span>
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
              <Icon name="close" size={18} />
            </M3eIconButton>
          </div>
        }
      </div>
      <div className="m3-dialog-body">
        <form
          onSubmit={event => {
            event.preventDefault()
            void handleSave()
          }}
          className="m3-stack m3-gap-4"
        >
          {/* Online Search Completion */}
          <div className="m3-surface-box m3-stack m3-gap-2-5">
            <div className="m3-between m3-wrap">
              <M3eButton
                variant={searchOpen ? 'tonal' : 'outlined'}
                size="extra-small"
                type="button"
                data-tone={searchOpen ? 'primary' : 'neutral'}
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented) return
                  const next = !searchOpen
                  setSearchOpen(next)
                  if (next && searchResults.length === 0 && !searching)
                    handleStartSearch(searchKeyword || name)
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="search" size={14} />}
                </span>
                {searchOpen
                  ? t('shelf.collapseMetaSearch', '收起联网补全')
                  : t('shelf.expandMetaSearch', '联网补全封面与作者')}
              </M3eButton>
              {searchOpen && searching && (
                <div className="m3-row m3-gap-1-5">
                  <M3eLoadingIndicator
                    variant="uncontained"
                    aria-label="Loading"
                    className="m3-loading-indicator"
                    style={
                      {
                        '--m3e-loading-indicator-active-indicator-size': '14px',
                        '--m3e-loading-indicator-container-size': '14px',
                        width: '14px',
                        height: '14px',
                        flexShrink: 0,
                      } as CSSProperties
                    }
                  />
                  <span className="m3-body-xs m3-muted">{t('shelf.searchingSources', '检索中…')}</span>
                </div>
              )}
            </div>

            {searchOpen && (
              <div className="m3-stack m3-gap-2-5">
                <div className="m3-row">
                  <M3eTextField
                    type="text"
                    value={searchKeyword}
                    placeholder={t('shelf.metaSearchPlaceholder', '输入书名搜索书源')}
                    hideSubscript="always"
                    onInput={event => setSearchKeyword?.((event.currentTarget as M3eTextFieldElement).value)}
                    onKeyDown={e => {
                      if (e.defaultPrevented) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleStartSearch()
                      }
                    }}
                    className="m3-text-field"
                    style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1 })}
                  >
                    <span slot="prefix" className="m3-field-prefix-icon">
                      {<Icon name="search" size={15} />}
                    </span>
                  </M3eTextField>
                  {searching ? (
                    <M3eButton
                      variant="tonal"
                      size="small"
                      type="button"
                      data-tone="danger"
                      className="m3-btn m3-btn-sm"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        stopSearch?.()
                      }}
                    >
                      {t('common.pause', '停止')}
                    </M3eButton>
                  ) : (
                    <M3eButton
                      variant="filled"
                      size="small"
                      type="button"
                      className="m3-btn m3-btn-sm"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        handleStartSearch()
                      }}
                    >
                      <span slot="icon" className="m3-slot-icon">
                        {<Icon name="search" size={14} />}
                      </span>
                      {t('common.search', '搜索')}
                    </M3eButton>
                  )}
                </div>

                {searchProgress && (
                  <div className="m3-stack m3-gap-1-5">
                    <div className="m3-between">
                      <span className="m3-body-xs m3-muted">
                        {searchProgress.completedSources}/{searchProgress.totalSources} 书源
                        {searchProgress.matchedSources > 0 ? ` · 命中 ${searchProgress.matchedSources}` : ''}
                      </span>
                      <span className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs">
                        <span className="m3-tag-label">{searchResults.length} 条</span>
                      </span>
                    </div>
                    <M3eLinearProgressIndicator
                      variant="wavy"
                      mode="determinate"
                      value={
                        searchProgress.totalSources > 0
                          ? (searchProgress.completedSources / searchProgress.totalSources) * 100
                          : 0
                      }
                      max={100}
                      style={{ width: '100%' }}
                    />
                  </div>
                )}

                {searchError && (
                  <div className="m3-card m3-alert-card m3-alert-error">
                    <div role="alert" className="m3-alert">
                      <div className="m3-alert-body">
                        <div className="m3-alert-content">{searchError}</div>
                      </div>
                    </div>
                  </div>
                )}

                {searchResults.length > 0 && (
                  <div className="m3-stack" style={{ gap: 6, maxHeight: 220, overflowY: 'auto' }}>
                    {searchResults.map((cand, idx) => {
                      const candCover = sanitizeImageUrl(cand.coverUrl)
                      const isChosen = coverUrl === cand.coverUrl && author === cand.author
                      return (
                        <M3eCard
                          key={`${cand.sourceId}_${cand.bookUrl}_${idx}`}
                          variant="outlined"
                          className="m3-card m3-card-outlined"
                          style={
                            {
                              '--legado-card-padding': '8px',
                              '--legado-card-border-color': isChosen
                                ? 'var(--md-sys-color-primary)'
                                : undefined,
                              '--m3e-outlined-card-outline-color': isChosen
                                ? 'var(--md-sys-color-primary)'
                                : undefined,
                            } as CSSProperties
                          }
                        >
                          <div className="m3-card-body">
                            <div className="m3-row" style={{ alignItems: 'center', gap: 10 }}>
                              <div style={{ width: 38 }} className="legado-cover-frame">
                                <BookCover coverUrl={candCover ?? undefined} name={cand.name} />
                              </div>
                              <div className="m3-stack m3-flex-1 m3-gap-0-5">
                                <div className="m3-row m3-gap-1-5">
                                  <span className="m3-body-xs m3-truncate m3-strong">{cand.name}</span>
                                  <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                                    <span className="m3-tag-label">{cand.sourceId}</span>
                                  </span>
                                </div>
                                <span className="m3-body-xs m3-muted m3-truncate">
                                  {cand.author || t('common.unknownAuthor', '未知作者')}
                                </span>
                              </div>
                              <M3eButton
                                variant={isChosen ? 'filled' : 'tonal'}
                                size="extra-small"
                                type="button"
                                className="m3-btn m3-btn-xs"
                                onClick={e => {
                                  if (e.defaultPrevented) return
                                  handleApplyCandidate(cand)
                                }}
                              >
                                <span slot="icon" className="m3-slot-icon">
                                  {<Icon name={isChosen ? 'check' : 'plus'} size={12} />}
                                </span>
                                {isChosen
                                  ? t('shelf.appliedCandidate', '已选用')
                                  : t('shelf.applyCandidate', '选用')}
                              </M3eButton>
                            </div>
                          </div>
                        </M3eCard>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Cover & Upload */}
          <div className="m3-row-wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
            <div className="m3-stack" style={{ alignItems: 'center', width: 104, gap: 6 }}>
              <div style={{ width: 96 }} className="legado-cover-frame">
                {previewSrc && sanitizeImageUrl(previewSrc) ? (
                  <img
                    src={sanitizeImageUrl(previewSrc)!}
                    alt={t('shelf.coverPreview', '封面预览')}
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="legado-cover-fallback">
                    <span>{name.trim().slice(0, 1) || '书'}</span>
                  </div>
                )}
              </div>
              {(uploadedCoverKey || (coverUrl !== '' && (item.coverKey || coverUrl))) && (
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  data-tone="danger"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    setUploadedCoverKey(null)
                    setCoverUrl('')
                  }}
                >
                  {t('shelf.clearCover', '清除封面')}
                </M3eButton>
              )}
              {(uploadedCoverKey !== null || coverUrl === '') && (
                <M3eButton
                  variant="text"
                  size="extra-small"
                  type="button"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    setUploadedCoverKey(null)
                    setCoverUrl(null)
                  }}
                >
                  {t('shelf.restoreCover', '恢复原封面')}
                </M3eButton>
              )}
            </div>

            <div className="m3-stack" style={{ flex: 1, minWidth: 220, gap: 10 }}>
              <div>
                <input
                  type="file"
                  ref={fileInputRef}
                  style={{ display: 'none' }}
                  accept="image/jpeg,image/png,image/webp,image/gif,image/bmp,.jpg,.jpeg,.png,.webp,.gif,.bmp"
                  onChange={handleUploadCover}
                />
                <M3eButton
                  variant="outlined"
                  size="small"
                  type="button"
                  loading={uploadingCover}
                  data-tone="neutral"
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || uploadingCover) return
                    fileInputRef.current?.click()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="upload" size={14} />}
                  </span>
                  {uploadingCover ? t('shelf.uploadingCover', '上传中…') : t('shelf.uploadCover', '上传封面')}
                </M3eButton>
              </div>

              <M3eTextField
                type="text"
                value={coverUrl === null ? '' : coverUrl}
                label={t('shelf.coverUrl', '封面 URL')}
                placeholder="https://example.com/cover.jpg"
                onInput={event => {
                  const val = (event.currentTarget as M3eTextFieldElement).value
                  setUploadedCoverKey(null)
                  setCoverUrl(val)
                }}
                className="m3-text-field"
                style={{ width: '100%' } as CSSProperties}
              >
                <span slot="prefix" className="m3-field-prefix-icon">
                  {<Icon name="image" size={15} />}
                </span>
              </M3eTextField>

              {candidateCovers.length > 0 && (
                <div className="m3-stack m3-gap-1-5">
                  <span className="m3-body-xs m3-muted m3-strong">备选封面 ({candidateCovers.length})</span>
                  <div className="m3-row-wrap">
                    {candidateCovers.map(c => {
                      const isSelected = !uploadedCoverKey && coverUrl === c.coverUrl
                      return (
                        <M3eCard
                          key={c.coverUrl}
                          variant="outlined"
                          actionable={true}
                          className="m3-card m3-card-outlined"
                          style={
                            {
                              width: 64,
                              '--legado-card-padding': '4px',
                              '--legado-card-border-color': isSelected
                                ? 'var(--md-sys-color-primary)'
                                : undefined,
                              '--m3e-outlined-card-outline-color': isSelected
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
                            setUploadedCoverKey(null)
                            setCoverUrl(c.coverUrl)
                          }}
                        >
                          <div className="m3-card-body">
                            <div className="legado-cover-frame" style={{ width: '100%' }}>
                              <BookCover coverUrl={c.coverUrl} name={c.sourceId} />
                            </div>
                            <div
                              className="m3-body-xs m3-muted m3-truncate"
                              style={{ fontSize: 10, textAlign: 'center', marginTop: 2 }}
                            >
                              {c.sourceId}
                            </div>
                          </div>
                        </M3eCard>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          <M3eDivider vertical={false} />

          <div className="m3-grid-2">
            <M3eTextField
              type="text"
              value={name}
              label={t('shelf.bookTitle', '书名')}
              placeholder={t('shelf.bookTitleRequired', '请输入书名')}
              required
              onInput={event => setName?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={{ width: '100%' } as CSSProperties}
            ></M3eTextField>
            <M3eTextField
              type="text"
              value={author}
              label={t('shelf.author', '作者')}
              placeholder={t('shelf.authorOptional', '作者（可选）')}
              onInput={event => setAuthor?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={{ width: '100%' } as CSSProperties}
            ></M3eTextField>
            <M3eDropdown
              label={t('shelf.group', '所属分组')}
              value={encodeDropdownValue(groupName ?? '')}
              aria-label={t('shelf.group', '所属分组')}
              className="m3-select-inner"
              style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
              onChange={e => {
                const nextValue = decodeDropdownValue((e.currentTarget as M3eDropdownElement).value)
                if (nextValue !== (groupName || '')) {
                  setGroupName(nextValue || undefined)
                }
              }}
            >
              {(
                [
                  { value: '', label: `(${t('search.scopeUngrouped', '未分组')})` },
                  ...groups.map(g => ({ value: g.name, label: g.name })),
                ] as Array<{ value: string; label: string; disabled?: boolean }>
              ).map(opt => (
                <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
                  {opt.label}
                </M3eOption>
              ))}
            </M3eDropdown>
            <M3eTextField
              type="text"
              value={customVariable}
              label={t('shelf.bookVariable', '书籍变量')}
              placeholder="custom（如音色编号）"
              onInput={event => setCustomVariable?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={{ width: '100%' } as CSSProperties}
            ></M3eTextField>
          </div>

          {localItem && (
            <>
              <M3eDivider vertical={false} />
              <div className="m3-stack" style={{ gap: 10 }}>
                <div className="m3-between m3-wrap" style={{ gap: 8 }}>
                  <div className="m3-row m3-gap-2">
                    <span className="m3-label-md">本地源文件</span>
                    {localExt && (
                      <span className="m3-tag m3-tag-tonal m3-tag-secondary">
                        <span className="m3-tag-label">{localExt.toUpperCase()}</span>
                      </span>
                    )}
                    {item.localFileSize != null && (
                      <span className="m3-body-xs m3-muted">{formatFileSize(item.localFileSize)}</span>
                    )}
                  </div>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      const a = document.createElement('a')
                      a.href = api.localBookFileUrl(item.bookUrl, true, item.localFileSha256)
                      a.download = `${item.name}${localExt ? `.${localExt}` : ''}`
                      a.click()
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="download" size={14} />}
                    </span>
                    下载原文件
                  </M3eButton>
                </div>
                {canSwitchDelivery ? (
                  <M3eDropdown
                    label="Kindle 同步方式"
                    value={localDeliveryMode}
                    aria-label="Kindle 同步方式"
                    className="m3-select-inner"
                    style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
                    onChange={e => {
                      const value = (e.currentTarget as M3eDropdownElement).value
                      const nextValue = typeof value === 'string' ? value : ''
                      if (nextValue !== localDeliveryMode) {
                        setLocalDeliveryMode(nextValue as LocalDeliveryMode)
                        setDeliveryModeDirty(true)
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
                ) : (
                  <div className="m3-body-xs m3-muted">
                    {isFixedLayoutExt(localExt)
                      ? 'Kindle 同步方式：原文件直传（固定版式/漫画保持原文件下发至 KOReader）'
                      : 'Kindle 同步方式：自动打包为精简 EPUB 下发至 KOReader'}
                  </div>
                )}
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
        </form>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="outlined"
              size="small"
              type="button"
              disabled={saving}
              data-tone="neutral"
              className="m3-btn"
              onClick={e => {
                if (e.defaultPrevented || saving) return
                onClose?.()
              }}
            >
              {t('common.cancel', '取消')}
            </M3eButton>
            <M3eButton
              variant="filled"
              size="small"
              type="button"
              loading={saving}
              className="m3-btn"
              onClick={() => {
                void handleSave()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {saving ? t('common.saving', '保存中…') : t('common.saveChanges', '保存修改')}
            </M3eButton>
          </>
        }
      </div>
    </M3eDialog>
  )
}

function ManageActionItem({
  icon,
  title,
  description,
  danger,
  busy,
  disabled,
  onClick,
}: {
  icon: React.ComponentProps<typeof Icon>['name']
  title: string
  description?: string
  danger?: boolean
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <div
      role="listitem"
      className="m3-list-item m3-list-item-rounded m3-list-item-clickable"
      style={
        {
          ...{
            ...(danger ? { color: 'var(--md-sys-color-error)' } : null),
            ...(disabled || busy ? { opacity: 0.55, pointerEvents: 'none' as const } : null),
          },
        } as CSSProperties
      }
    >
      <span className="m3-list-item-icon">
        {
          <span
            style={{
              color: danger ? 'var(--md-sys-color-error)' : 'var(--md-sys-color-primary)',
              display: 'inline-flex',
            }}
          >
            <Icon name={icon} size={18} />
          </span>
        }
      </span>
      <button
        type="button"
        className="m3-list-item-trigger"
        onClick={e => {
          if (e.defaultPrevented) return
          if (!disabled && !busy) onClick()
        }}
      >
        <span className="m3-list-item-content">
          <span className="m3-list-item-headline">{title}</span>
          <span className="m3-list-item-desc">{description}</span>
        </span>
      </button>
      <span className="m3-list-item-end">
        {busy ? (
          <M3eLoadingIndicator
            variant="uncontained"
            aria-label="Loading"
            className="m3-loading-indicator"
            style={
              {
                '--m3e-loading-indicator-active-indicator-size': '16px',
                '--m3e-loading-indicator-container-size': '16px',
                width: '16px',
                height: '16px',
                flexShrink: 0,
              } as CSSProperties
            }
          />
        ) : (
          <Icon name="chevronRight" size={16} />
        )}
      </span>
    </div>
  )
}

export function BookManageModal({
  item,
  groups,
  onClose,
  onOpenDetail,
  onExport,
  onSwitchSource,
  onCache,
  onCancelCache,
  onSetCanUpdate,
  updateSettingBusy,
  onToggleCompleted,
  onUpdateInfo,
  onClearCache,
  removeBusy,
  onRemove,
}: {
  item: BookshelfItem
  groups: BookGroup[]
  onClose: () => void
  onOpenDetail: () => void
  onExport: () => void
  onSwitchSource: () => void
  onCache: (chapterConcurrency?: number) => Promise<boolean>
  onCancelCache: () => void
  onSetCanUpdate: (canUpdate: boolean) => Promise<void>
  updateSettingBusy: boolean
  onToggleCompleted: () => void
  onUpdateInfo: (updated: BookshelfItem) => void
  onClearCache: () => void
  removeBusy?: boolean
  onRemove: () => Promise<boolean>
}) {
  const { t } = useTranslation()
  const [editingInfo, setEditingInfo] = useState(false)
  const [recleaning, setRecleaning] = useState(false)
  const [reparsing, setReparsing] = useState(false)
  const [cacheConcurrencyOpen, setCacheConcurrencyOpen] = useState(false)
  const [cacheStarting, setCacheStarting] = useState(false)
  const [ignoringEmptyChapter, setIgnoringEmptyChapter] = useState(false)
  const isQueued = item.cacheState === 'pending'
  const isCaching = item.cacheState === 'caching'
  const isReady = item.cacheState === 'ready'
  const isFailed = item.cacheState === 'failed'
  const hasEmptyContentFailure = isFailed && Boolean(item.cacheError?.includes('正文规则未提取到内容'))
  const percent = Math.min(100, Math.round((item.cachedChapters / Math.max(1, item.totalChapters || 1)) * 100))

  if (editingInfo) {
    return (
      <BookInfoEditModal
        item={item}
        groups={groups}
        onSaved={updated => {
          onUpdateInfo(updated)
          setEditingInfo(false)
        }}
        onClose={() => setEditingInfo(false)}
      />
    )
  }

  const statusText = item.isReadFinished
    ? t('shelf.statusRead', '已读')
    : item.isReading
      ? `读至第 ${(item.chapterIndex ?? 0) + 1} 章`
      : item.isUnread
        ? t('shelf.statusUnread', '未读')
        : item.completed
          ? t('shelf.completed', '已读完')
          : item.chapterIndex === undefined
            ? t('shelf.justAdded', '刚加入书架')
            : `读至第 ${item.chapterIndex + 1} 章`

  return (
    <>
      <M3eDialog
        open
        className="m3-dialog m3-dialog-md  "
        disableClose={editingInfo || cacheConcurrencyOpen}
        onClosed={onClose}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between" style={{ alignItems: 'flex-start' }}>
              <div className="m3-row" style={{ alignItems: 'flex-start', gap: 12, flex: 1 }}>
                <div style={{ width: 52 }} className="legado-cover-frame">
                  <BookCover coverKey={item.coverKey} coverUrl={item.coverUrl} name={item.name} />
                </div>
                <div className="m3-stack m3-flex-1 m3-gap-1">
                  <span className="m3-title-md m3-truncate">{item.name}</span>
                  <span className="m3-body-xs m3-muted m3-truncate">
                    {item.author || t('common.unknownAuthor', '未知作者')}
                  </span>
                  <span
                    className="m3-tag m3-tag-tonal m3-tag-primary m3-tag-xs"
                    style={{ ...{ alignSelf: 'flex-start' } } as CSSProperties}
                  >
                    <span className="m3-tag-label">{statusText}</span>
                  </span>
                </div>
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
                <Icon name="close" size={18} />
              </M3eIconButton>
            </div>
          }
        </div>
        <div className="m3-dialog-body">
          <div className="m3-stack m3-gap-2-5">
            {item.updateError && (
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="alert" size={16} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">
                      {t('shelf.lastRefreshFailed', '上次目录刷新失败，已保留原目录')}
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="m3-surface-box m3-between">
              <div className="m3-row m3-gap-2-5">
                <Icon name="bookmark" size={18} />
                <span className="m3-body-sm m3-medium">{t('shelf.group', '所属分组')}</span>
              </div>
              <M3eDropdown
                label={t('shelf.group', '所属分组')}
                hideLabel
                value={encodeDropdownValue(item.groupName ?? '')}
                aria-label={t('shelf.modifyGroup', '修改所属分组')}
                hideSubscript="always"
                className="m3-select-inner"
                style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
                  width: 150,
                })}
                onChange={async e => {
                  const nextValue = decodeDropdownValue((e.currentTarget as M3eDropdownElement).value)
                  if (nextValue !== (item.groupName || '')) {
                    const newGroup = nextValue || null
                    try {
                      const updated = await api.updateBookGroup(item.sourceId, item.bookUrl, newGroup)
                      onUpdateInfo(updated)
                      toast.success(
                        newGroup
                          ? t('shelf.movedToGroup', '已移入「{{group}}」分组', { group: newGroup })
                          : t('shelf.movedToUngrouped', '已移入「未分组」'),
                      )
                    } catch (err) {
                      toast.error(
                        err instanceof Error ? err.message : t('shelf.updateGroupFailed', '更新分组失败'),
                      )
                    }
                  }
                }}
              >
                {(
                  [
                    { value: '', label: t('search.scopeUngrouped', '未分组') },
                    ...groups.map(g => ({ value: g.name, label: g.name })),
                  ] as Array<{ value: string; label: string; disabled?: boolean }>
                ).map(opt => (
                  <M3eOption key={opt.value} value={encodeDropdownValue(opt.value)} disabled={opt.disabled}>
                    {opt.label}
                  </M3eOption>
                ))}
              </M3eDropdown>
            </div>

            {!isLocalBook(item) && (isCaching || isQueued) && (
              <div className="m3-surface-box m3-stack m3-gap-2">
                <div className="m3-between">
                  <div className="m3-stack m3-gap-0-5">
                    <span className="m3-title-sm">
                      {isQueued ? t('shelf.cachePending', '缓存排队中') : t('shelf.cachingAll', '离线缓存中')}
                    </span>
                    <span className="m3-body-xs m3-muted">
                      {percent}% · {item.cachedChapters}/{item.totalChapters || '?'} 章
                    </span>
                  </div>
                  <M3eButton
                    variant="tonal"
                    size="extra-small"
                    type="button"
                    data-tone="danger"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      onCancelCache?.()
                    }}
                  >
                    {t('shelf.cancelCacheLink', '取消')}
                  </M3eButton>
                </div>
                <M3eLinearProgressIndicator
                  variant="wavy"
                  mode="determinate"
                  value={percent}
                  max={100}
                  style={{ width: '100%' }}
                />
              </div>
            )}

            <div role="list" className="m3-list">
              {!isLocalBook(item) && (
                <ManageActionItem
                  icon={item.canUpdate === false ? 'refresh' : 'stop'}
                  title={
                    item.canUpdate === false
                      ? t('shelf.resumeUpdates', '恢复目录更新')
                      : t('shelf.pauseUpdates', '停止目录更新')
                  }
                  busy={updateSettingBusy}
                  onClick={() => void onSetCanUpdate(!item.canUpdate)}
                />
              )}
              <ManageActionItem
                icon="file"
                title={t('shelf.viewDetails', '书籍详情')}
                onClick={() => {
                  onClose()
                  onOpenDetail()
                }}
              />
              <ManageActionItem
                icon="edit"
                title={t('shelf.editBookInfo', '编辑信息')}
                onClick={() => setEditingInfo(true)}
              />
              <ManageActionItem icon="download" title="导出书籍" onClick={onExport} />
              {!isLocalBook(item) && (
                <ManageActionItem
                  icon="sliders"
                  title={t('source.switchSourceTitle', '切换书源')}
                  description={
                    item.alternateSources?.length ? `${item.alternateSources.length} 个备选源` : undefined
                  }
                  onClick={() => {
                    onClose()
                    onSwitchSource()
                  }}
                />
              )}
              {!isLocalBook(item) && !isCaching && !isQueued && (
                <ManageActionItem
                  icon="cloudDownload"
                  title={
                    isReady
                      ? t('shelf.recacheOrVerify', '重新缓存 / 校验')
                      : isFailed
                        ? t('shelf.retryCache', '重试缓存')
                        : t('shelf.cacheAllTitle', '离线缓存')
                  }
                  description={
                    isReady
                      ? `已缓存 ${item.cachedChapters} 章`
                      : isFailed
                        ? item.cacheError || '缓存中断'
                        : undefined
                  }
                  onClick={() => {
                    if ((item.bookKind ?? 'novel') === 'novel') setCacheConcurrencyOpen(true)
                    else void onCache()
                  }}
                />
              )}
              {!isLocalBook(item) && hasEmptyContentFailure && (
                <ManageActionItem
                  icon="volume2"
                  title={
                    ignoringEmptyChapter
                      ? t('shelf.ignoreEmptyChapterBusy', '处理中…')
                      : t('shelf.ignoreEmptyChapter', '将失败空章标为空卷')
                  }
                  busy={ignoringEmptyChapter}
                  onClick={async () => {
                    const confirmed = await confirmDialog({
                      title: t('shelf.ignoreEmptyChapter', '将失败空章标为空卷'),
                      message: t(
                        'shelf.ignoreEmptyChapterConfirm',
                        '确认将该失败空章标记为空卷标题并重新校验全书？',
                      ),
                      confirmLabel: '确认标记',
                    })
                    if (!confirmed) return
                    setIgnoringEmptyChapter(true)
                    try {
                      const result = await api.ignoreFailedEmptyChapter(item.sourceId, item.bookUrl)
                      toast.success(
                        t(
                          'shelf.ignoreEmptyChapterSuccess',
                          '已将「{{title}}」标记为空卷，正在重新校验全书缓存',
                          { title: result.title },
                        ),
                      )
                      onUpdateInfo({ ...item, cacheState: 'caching', cacheError: undefined })
                      onClose()
                    } catch (err) {
                      toast.error(
                        err instanceof Error
                          ? err.message
                          : t('shelf.ignoreEmptyChapterFailed', '标记空卷失败'),
                      )
                    } finally {
                      setIgnoringEmptyChapter(false)
                    }
                  }}
                />
              )}
              <ManageActionItem
                icon="sliders"
                title={
                  recleaning ? t('shelf.recleaningDesc', '清洗中…') : t('shelf.recleanRules', '重洗净化规则')
                }
                busy={recleaning}
                onClick={async () => {
                  setRecleaning(true)
                  try {
                    const res = await api.recleanBookCache(item.sourceId, item.bookUrl)
                    if (res.recleanedChapters > 0) {
                      toast.success(
                        t('shelf.recleanSuccess', '《{{name}}》重新清洗完成，共处理 {{count}} 章', {
                          name: item.name,
                          count: res.recleanedChapters,
                        }),
                      )
                      onUpdateInfo(item)
                    } else {
                      toast.info(
                        t('shelf.recleanNoChapters', '《{{name}}》暂无已缓存章节', { name: item.name }),
                      )
                    }
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : t('shelf.recleanFailed', '重新清洗失败'))
                  } finally {
                    setRecleaning(false)
                  }
                }}
              />
              {isLocalBook(item) && (
                <ManageActionItem
                  icon="refresh"
                  title={
                    reparsing
                      ? t('shelf.reparsingDesc', '解析中…')
                      : t('shelf.reparseLocalRules', '重新解析本地文件')
                  }
                  busy={reparsing}
                  onClick={async () => {
                    setReparsing(true)
                    try {
                      const res = await api.reparseLocalBooks({
                        sourceId: item.sourceId,
                        bookUrl: item.bookUrl,
                      })
                      if (res.reparsed > 0) {
                        toast.success(
                          t('shelf.reparseLocalSuccess', '《{{name}}》已重新解析，共 {{count}} 章', {
                            name: item.name,
                            count: res.chapters,
                          }),
                        )
                        onUpdateInfo(item)
                      } else {
                        toast.info(
                          res.items[0]?.error ??
                            t('shelf.reparseLocalSkipped', '《{{name}}》无需重新解析', { name: item.name }),
                        )
                      }
                    } catch (err) {
                      toast.error(
                        err instanceof Error ? err.message : t('shelf.reparseLocalFailed', '重新解析失败'),
                      )
                    } finally {
                      setReparsing(false)
                    }
                  }}
                />
              )}
              <ManageActionItem
                icon="check"
                title={
                  item.completed
                    ? t('shelf.markAsReading', '标为在读')
                    : t('shelf.markAsCompleted', '标为已读')
                }
                onClick={() => {
                  onClose()
                  onToggleCompleted()
                }}
              />
              <M3eDivider vertical={false} />
              {!isLocalBook(item) && (
                <ManageActionItem
                  icon="trash"
                  danger
                  title={t('shelf.clearCache', '清除缓存')}
                  onClick={onClearCache}
                />
              )}
              <ManageActionItem
                icon="close"
                danger
                busy={removeBusy}
                title={t('shelf.removeFromShelf', '移出书架')}
                onClick={async () => {
                  const removed = await onRemove()
                  if (removed) onClose()
                }}
              />
            </div>
          </div>
        </div>
      </M3eDialog>

      {cacheConcurrencyOpen && (
        <CacheConcurrencyDialog
          bookName={item.name}
          busy={cacheStarting}
          onCancel={() => setCacheConcurrencyOpen(false)}
          onConfirm={chapterConcurrency => {
            setCacheStarting(true)
            void onCache(chapterConcurrency)
              .then(success => {
                if (success) setCacheConcurrencyOpen(false)
              })
              .finally(() => setCacheStarting(false))
          }}
        />
      )}
    </>
  )
}

export function ClearCacheScopeModal({
  item,
  busy,
  busyScope,
  onPick,
  onClose,
}: {
  item: BookshelfItem
  busy: boolean
  busyScope?: ClearCacheScope | null
  onPick: (scope: ClearCacheScope) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <M3eDialog open className="m3-dialog m3-dialog-sm  " disableClose={busy} onClosed={onClose}>
      <div
        slot="header"
        className="m3-dialog-header-slot"
      >{`${t('shelf.clearCacheTitle', '清除缓存')} · ${item.name}`}</div>
      <div className="m3-dialog-body">
        <div
          role="listbox"
          className="m3-segmented-list m3-segmented-list-danger"
          style={
            {
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderRadius: '16px',
              overflow: 'hidden',
            } as CSSProperties
          }
          aria-label={t('shelf.clearCacheTitle', '清除缓存')}
        >
          {(
            [
              {
                value: 'server',
                headline: t('shelf.clearCacheServer', '清除服务器缓存'),
                leadingIcon: <Icon name="cloudDownload" size={18} />,
                trailingText: busyScope === 'server' ? t('common.processing', '处理中…') : undefined,
                trailingIcon: busyScope === 'server' ? undefined : <Icon name="chevronRight" size={16} />,
              },
              {
                value: 'browser',
                headline: t('shelf.clearCacheBrowser', '清除浏览器缓存'),
                leadingIcon: <Icon name="download" size={18} />,
                trailingText: busyScope === 'browser' ? t('common.processing', '处理中…') : undefined,
                trailingIcon: busyScope === 'browser' ? undefined : <Icon name="chevronRight" size={16} />,
              },
              {
                value: 'both',
                headline: t('shelf.clearCacheBoth', '全部清除'),
                leadingIcon: <Icon name="trash" size={18} />,
                trailingText: busyScope === 'both' ? t('common.processing', '处理中…') : undefined,
                trailingIcon: busyScope === 'both' ? undefined : <Icon name="chevronRight" size={16} />,
              },
            ] as Array<{
              value: string
              headline: string
              supportingText?: string
              leadingIcon?: ReactNode
              trailingText?: string
              trailingIcon?: ReactNode
              disabled?: boolean
            }>
          ).map(item => (
            <button
              key={item.value}
              type="button"
              disabled={Boolean(busy) || Boolean(item.disabled)}
              aria-selected={Boolean((busyScope ?? '') === item.value)}
              onClick={() => {
                if (busy || item.disabled) return
                if (item.value === 'server' || item.value === 'browser' || item.value === 'both') {
                  onPick(item.value)
                }
              }}
              className="m3-segmented-list-item"
            >
              {item.leadingIcon ? (
                <span className="m3-segmented-list-item-icon">{item.leadingIcon}</span>
              ) : null}
              <span className="m3-segmented-list-item-text">
                <span className="m3-segmented-list-item-headline">{item.headline}</span>
                {item.supportingText ? (
                  <span className="m3-segmented-list-item-support">{item.supportingText}</span>
                ) : null}
              </span>
              <span className="m3-segmented-list-item-trail">
                {item.trailingText ? <span>{item.trailingText}</span> : null}
                {item.trailingIcon ? <span>{item.trailingIcon}</span> : null}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <M3eButton
            variant="text"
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
            {t('common.cancel', '取消')}
          </M3eButton>
        }
      </div>
    </M3eDialog>
  )
}

export function GroupManageModal({
  groups,
  onClose,
  onGroupsChanged,
}: {
  groups: BookGroup[]
  onClose: () => void
  onGroupsChanged: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [newGroupName, setNewGroupName] = useState('')
  const [adding, setAdding] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editingName, setEditingName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const handleAddGroup = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (adding) return
    const trimmed = newGroupName.trim()
    if (!trimmed) return
    setAdding(true)
    setError('')
    try {
      await api.createBookGroup(trimmed)
      setNewGroupName('')
      await onGroupsChanged()
      toast.success(t('shelf.groupCreated', '分组「{{name}}」创建成功', { name: trimmed }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('shelf.createGroupFailed', '创建分组失败'))
    } finally {
      setAdding(false)
    }
  }

  const handleRename = async (group: BookGroup) => {
    const trimmed = editingName.trim()
    if (!trimmed || trimmed === group.name) {
      setEditingId(null)
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.renameBookGroup(group.name, trimmed)
      setEditingId(null)
      await onGroupsChanged()
      toast.success(t('shelf.groupRenamed', '分组已重命名为「{{name}}」', { name: trimmed }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('shelf.renameGroupFailed', '重命名失败'))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (group: BookGroup) => {
    const confirmMsg = group.bookCount > 0
      ? t('shelf.deleteGroupConfirmWithCount', '确定删除分组「{{name}}」吗？组内 {{count}} 本书籍将自动归入“未分组”，书籍不会被删除。', { name: group.name, count: group.bookCount })
      : t('shelf.deleteGroupConfirm', '确定删除分组「{{name}}」吗？', { name: group.name })
    const confirmed = await confirmDialog({
      title: '删除分组',
      message: confirmMsg,
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    setBusy(true)
    setError('')
    try {
      await api.deleteBookGroup(group.name)
      await onGroupsChanged()
      toast.info(t('shelf.groupDeleted', '已删除分组「{{name}}」', { name: group.name }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('shelf.deleteGroupFailed', '删除失败'))
    } finally {
      setBusy(false)
    }
  }

  const handleMove = async (index: number, direction: 'up' | 'down') => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1
    if (targetIndex < 0 || targetIndex >= groups.length) return
    const reordered = [...groups]
    const temp = reordered[index]
    reordered[index] = reordered[targetIndex]
    reordered[targetIndex] = temp
    setBusy(true)
    try {
      await api.reorderBookGroups(reordered.map(g => g.name))
      await onGroupsChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('shelf.reorderGroupFailed', '调整排序失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-md  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {t('shelf.groupManageTitle', '书架分组')}
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          <form onSubmit={handleAddGroup} className="m3-row">
            <M3eTextField
              type="text"
              value={newGroupName}
              label={t('shelf.groupNameLabel', '分组名称')}
              floatLabel="always"
              placeholder={t('shelf.groupNamePlaceholder', '输入新分组名称')}
              hideSubscript="always"
              disabled={adding || busy}
              onInput={event => setNewGroupName?.((event.currentTarget as M3eTextFieldElement).value)}
              className="m3-text-field"
              style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1 })}
            ></M3eTextField>
            <M3eButton
              variant="filled"
              size="small"
              type="submit"
              loading={adding}
              disabled={!newGroupName.trim() || busy}
              className="m3-btn"
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              {t('shelf.createGroup', '新建')}
            </M3eButton>
          </form>

          {error && (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{error}</div>
                </div>
              </div>
            </div>
          )}

          <div className="m3-stack" style={{ gap: 8, maxHeight: 320, overflowY: 'auto' }}>
            {groups.length === 0 ? (
              <div className="m3-body-sm m3-muted" style={{ textAlign: 'center', padding: '24px 0' }}>
                {t('shelf.groupEmptyTip', '暂无分组')}
              </div>
            ) : (
              groups.map((group, idx) => (
                <M3eCard
                  key={group.id}
                  variant="outlined"
                  className="m3-card m3-card-outlined"
                  style={{ '--legado-card-padding': '8px 12px' } as CSSProperties}
                >
                  <div className="m3-card-body">
                    {editingId === group.id ? (
                      <div className="m3-row">
                        <M3eTextField
                          type="text"
                          value={editingName}
                          hideSubscript="always"
                          onInput={event =>
                            setEditingName?.((event.currentTarget as M3eTextFieldElement).value)
                          }
                          onKeyDown={e => {
                            if (e.defaultPrevented) return
                            if (e.key === 'Enter') void handleRename(group)
                            if (e.key === 'Escape') setEditingId(null)
                          }}
                          ref={(el: any) => {
                            if (el && Boolean(true)) {
                              window.setTimeout(() => {
                                el.focus?.()
                              }, 60)
                            }
                          }}
                          className="m3-text-field"
                          style={Object.assign({ width: '100%' } as CSSProperties, { flex: 1 })}
                        ></M3eTextField>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          disabled={busy}
                          title={t('common.save', '保存')}
                          aria-label={t('common.save', '保存')}
                          data-tone="primary"
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented || busy) return
                            void handleRename(group)
                          }}
                        >
                          <Icon name="check" size={16} />
                        </M3eIconButton>
                        <M3eIconButton
                          variant="standard"
                          size="extra-small"
                          title={t('common.cancel', '取消')}
                          aria-label={t('common.cancel', '取消')}
                          className="m3-icon-btn m3-icon-btn-sm"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            setEditingId(null)
                          }}
                        >
                          <Icon name="close" size={16} />
                        </M3eIconButton>
                      </div>
                    ) : (
                      <div className="m3-page-toolbar m3-gap-2">
                        <div className="m3-row">
                          <span className="m3-title-sm m3-truncate" title={group.name}>{group.name}</span>
                          <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                            <span className="m3-tag-label">{group.bookCount} 本</span>
                          </span>
                        </div>
                        <div className="m3-row m3-gap-0-5">
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            disabled={idx === 0 || busy}
                            title="上移"
                            aria-label="上移"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented || idx === 0 || busy) return
                              void handleMove(idx, 'up')
                            }}
                          >
                            <Icon name="arrowUp" size={15} />
                          </M3eIconButton>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            disabled={idx === groups.length - 1 || busy}
                            title="下移"
                            aria-label="下移"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented || idx === groups.length - 1 || busy) return
                              void handleMove(idx, 'down')
                            }}
                          >
                            <Icon name="arrowDown" size={15} />
                          </M3eIconButton>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="重命名"
                            aria-label="重命名"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              setEditingId(group.id)
                              setEditingName(group.name)
                            }}
                          >
                            <Icon name="edit" size={15} />
                          </M3eIconButton>
                          <M3eIconButton
                            variant="standard"
                            size="extra-small"
                            title="删除分组"
                            aria-label="删除分组"
                            data-tone="danger"
                            className="m3-icon-btn m3-icon-btn-sm"
                            onClick={e => {
                              if (e.defaultPrevented) return
                              void handleDelete(group)
                            }}
                          >
                            <Icon name="trash" size={15} />
                          </M3eIconButton>
                        </div>
                      </div>
                    )}
                  </div>
                </M3eCard>
              ))
            )}
          </div>
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <M3eButton
            variant="filled"
            size="small"
            type="button"
            className="m3-btn"
            onClick={e => {
              if (e.defaultPrevented) return
              onClose?.()
            }}
          >
            {t('common.ok', '完成')}
          </M3eButton>
        }
      </div>
    </M3eDialog>
  )
}

export function BatchMoveGroupModal({
  groups,
  selectedCount,
  onClose,
  onSelectGroup,
}: {
  groups: BookGroup[]
  selectedCount: number
  onClose: () => void
  onSelectGroup: (groupName: string | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)

  const handleSelect = async (groupName: string | null) => {
    setBusy(true)
    try {
      await onSelectGroup(groupName)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-sm  " onClosed={onClose}>
      <div
        slot="header"
        className="m3-dialog-header-slot"
      >{`${t('shelf.batchMoveToGroup', '移动到分组')} (${selectedCount} 本)`}</div>
      <div className="m3-dialog-body">
        <div
          role="listbox"
          className="m3-segmented-list"
          style={
            {
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderRadius: '16px',
              overflow: 'hidden',
            } as CSSProperties
          }
          aria-label={t('shelf.batchMoveToGroup', '移动到分组')}
        >
          {(
            [
              {
                value: '__ungrouped__',
                headline: t('search.scopeUngrouped', '未分组'),
                supportingText: t('shelf.clearGroupBelonging', '清除当前分组归属'),
              },
              ...groups.map(g => ({
                value: `group:${g.name}`,
                headline: g.name,
                trailingText: `${g.bookCount} 本`,
              })),
            ] as Array<{
              value: string
              headline: string
              supportingText?: string
              leadingIcon?: ReactNode
              trailingText?: string
              trailingIcon?: ReactNode
              disabled?: boolean
            }>
          ).map(item => (
            <button
              key={item.value}
              type="button"
              disabled={Boolean(busy) || Boolean(item.disabled)}
              aria-selected={Boolean(undefined === item.value)}
              onClick={() => {
                if (busy || item.disabled) return
                if (busy) return
                if (item.value === '__ungrouped__') {
                  void handleSelect(null)
                } else if (item.value.startsWith('group:')) {
                  void handleSelect(item.value.slice('group:'.length))
                }
              }}
              className="m3-segmented-list-item"
            >
              {item.leadingIcon ? (
                <span className="m3-segmented-list-item-icon">{item.leadingIcon}</span>
              ) : null}
              <span className="m3-segmented-list-item-text">
                <span className="m3-segmented-list-item-headline">{item.headline}</span>
                {item.supportingText ? (
                  <span className="m3-segmented-list-item-support">{item.supportingText}</span>
                ) : null}
              </span>
              <span className="m3-segmented-list-item-trail">
                {item.trailingText ? <span>{item.trailingText}</span> : null}
                {item.trailingIcon ? <span>{item.trailingIcon}</span> : null}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <M3eButton
            variant="text"
            size="small"
            type="button"
            data-tone="neutral"
            className="m3-btn"
            onClick={e => {
              if (e.defaultPrevented) return
              onClose?.()
            }}
          >
            {t('common.cancel', '取消')}
          </M3eButton>
        }
      </div>
    </M3eDialog>
  )
}

export function ShelfBookDetailModal({
  item,
  source,
  onClose,
  onRead,
  onManage,
  onShelfChanged,
}: {
  item: BookshelfItem
  source?: SourceSummary
  onClose: () => void
  onRead: () => void
  onManage: () => void
  onShelfChanged: () => void
}) {
  const { t } = useTranslation()
  const [details, setDetails] = useState<BookDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [introExpanded, setIntroExpanded] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const detailsRequest = useRef<AbortController | null>(null)
  const canLogin = !isLocalBook(item) && source?.hasLogin !== false

  useEffect(() => {
    const controller = new AbortController()
    detailsRequest.current = controller
    setDetails(null)
    setError('')
    setLoading(true)
    void api.details(item.sourceId, item.bookUrl, {
      name: item.name,
      author: item.author,
      tocUrl: item.tocUrl,
      bookKind: item.bookKind,
      variables: parseBookVariables(item.variable),
    }, controller.signal).then(fresh => {
      if (!controller.signal.aborted) setDetails(fresh)
    }).catch(cause => {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : t('shelf.detailsLoadFailed', '无法从书源更新详情'))
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [item.author, item.bookKind, item.bookUrl, item.name, item.sourceId, item.tocUrl, item.variable, t])

  const name = cleanTitle(details?.name || item.name) || item.name
  const author = cleanAuthor(details?.author || item.author || '') || t('common.unknownAuthor', '未知作者')
  const resolvedKind = details?.bookKind || item.bookKind
  const kind = isLocalBook(item) || resolvedKind === 'local'
    ? t('shelf.localTag', '本地')
    : resolvedKind === 'comic'
      ? t('shelf.comicTag', '漫画')
      : resolvedKind === 'audio'
        ? t('shelf.audioTag', '听书')
        : t('shelf.novelTag', '小说')
  const latestChapter = details?.lastChapter?.trim() || item.latestChapterTitle || undefined
  const chapterIndex = item.chapterIndex == null ? null : item.chapterIndex + 1
  const status = item.isReadFinished
    ? t('shelf.statusRead', '已读')
    : item.isReading
      ? t('shelf.statusReading', '在读')
      : item.isUnread
        ? t('shelf.statusUnread', '未读')
        : item.completed
          ? t('shelf.completed', '已读完')
          : item.chapterIndex === undefined
            ? t('shelf.justAdded', '刚加入书架')
            : `读至第 ${item.chapterIndex + 1} 章`

  return (
    <>
      <M3eDialog open className="m3-dialog m3-dialog-lg  " disableClose={loginOpen} onClosed={onClose}>
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between">
              <span className="m3-truncate">{name}</span>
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
                <Icon name="close" size={18} />
              </M3eIconButton>
            </div>
          }
        </div>
        <div className="m3-dialog-body">
          <div className="m3-stack m3-gap-3-5">
            <div className="m3-row" style={{ alignItems: 'flex-start', gap: 14 }}>
              <div style={{ width: 84 }} className="legado-cover-frame">
                <BookCover
                  coverKey={item.coverKey}
                  coverUrl={details?.coverUrl || item.coverUrl}
                  name={name}
                />
              </div>
              <div className="m3-stack m3-flex-1 m3-gap-1-5">
                <span className="m3-body-sm m3-muted">{author}</span>
                <div className="m3-row-wrap m3-gap-1-5">
                  <span className="m3-tag m3-tag-tonal m3-tag-primary">
                    <span className="m3-tag-label">{kind}</span>
                  </span>
                  <span
                    className={[
                      'm3-tag',
                      'm3-tag-' + 'tonal',
                      'm3-tag-' + (item.isReadFinished ? 'success' : 'neutral'),
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <span className="m3-tag-label">{status}</span>
                  </span>
                  <span className="m3-tag m3-tag-outlined m3-tag-neutral">
                    <span className="m3-tag-label">{item.catalogChapters || item.totalChapters || 0} 章</span>
                  </span>
                </div>
                {latestChapter && (
                  <span className="m3-body-xs m3-muted m3-truncate" title={latestChapter}>
                    最新：{latestChapter}
                  </span>
                )}
              </div>
            </div>

            {loading && (
              <div className="m3-row">
                <M3eLoadingIndicator
                  variant="uncontained"
                  aria-label="Loading"
                  className="m3-loading-indicator"
                  style={
                    {
                      '--m3e-loading-indicator-active-indicator-size': '16px',
                      '--m3e-loading-indicator-container-size': '16px',
                      width: '16px',
                      height: '16px',
                      flexShrink: 0,
                    } as CSSProperties
                  }
                />
                <span className="m3-body-xs m3-muted">{t('shelf.loadingDetails', '正在更新书籍详情…')}</span>
              </div>
            )}
            {error && (
              <div className="m3-card m3-alert-card m3-alert-warning">
                <div role="status" className="m3-alert">
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{error}</div>
                  </div>
                </div>
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
                gap: 8,
              }}
            >
              <div className="m3-stat-tile">
                <span className="m3-stat-label">{t('shelf.readingProgressLabel', '阅读进度')}</span>
                <span className="m3-body-sm m3-strong">
                  {chapterIndex == null
                    ? t('shelf.notStarted', '尚未开始')
                    : `${chapterIndex} / ${item.catalogChapters || item.totalChapters || '?'}`}
                </span>
              </div>
              <div className="m3-stat-tile">
                <span className="m3-stat-label">{t('shelf.cacheStatus', '离线缓存')}</span>
                <span className="m3-body-sm m3-strong">
                  {item.cachedChapters} / {item.totalChapters || item.catalogChapters || '?'}
                </span>
              </div>
              <div className="m3-stat-tile">
                <span className="m3-stat-label">{t('shelf.group', '所属分组')}</span>
                <span className="m3-body-sm m3-truncate m3-strong">
                  {item.groupName || t('search.scopeUngrouped', '未分组')}
                </span>
              </div>
              <div className="m3-stat-tile">
                <span className="m3-stat-label">{t('shelf.updateStatus', '目录更新')}</span>
                <span
                  className="m3-body-sm"
                  style={{
                    fontWeight: 600,
                    color: item.updateError ? 'var(--md-sys-color-error)' : undefined,
                  }}
                >
                  {item.canUpdate === false ? '已停更' : item.updateError ? '更新失败' : '已启用'}
                </span>
              </div>
              {details?.kind && (
                <div className="m3-stat-tile">
                  <span className="m3-stat-label">{t('shelf.category', '分类')}</span>
                  <span className="m3-body-sm m3-truncate m3-strong">{details.kind}</span>
                </div>
              )}
              {details?.wordCount && (
                <div className="m3-stat-tile">
                  <span className="m3-stat-label">{t('library.wordCount', '字数')}</span>
                  <span className="m3-body-sm m3-strong">{details.wordCount}</span>
                </div>
              )}
              <div className="m3-stat-tile" style={{ gridColumn: '1 / -1' }}>
                <span className="m3-stat-label">{t('shelf.source', '书源')}</span>
                <span className="m3-body-xs m3-mono m3-truncate" title={item.sourceId}>
                  {source?.name ? `${source.name} (${item.sourceId})` : item.sourceId}
                </span>
              </div>
            </div>

            <div className="m3-surface-box m3-stack m3-gap-1-5">
              <span className="m3-body-xs m3-muted m3-strong">{t('shelf.bookIntro', '书籍简介')}</span>
              {details?.intro ? (
                <>
                  <div
                    className={introExpanded ? 'm3-body-sm' : 'm3-body-sm m3-clamp-2'}
                    style={{
                      whiteSpace: 'pre-line',
                      WebkitLineClamp: introExpanded ? undefined : 4,
                      lineHeight: 1.7,
                    }}
                  >
                    {details.intro}
                  </div>
                  {details.intro.length > 140 && (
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
                </>
              ) : !loading ? (
                <span className="m3-body-sm m3-muted">{t('shelf.noIntro', '该书源没有提供简介')}</span>
              ) : null}
            </div>
          </div>
        </div>
        <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
          {
            <>
              {canLogin && (
                <M3eButton
                  variant="text"
                  size="small"
                  type="button"
                  className="m3-btn"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    setLoginOpen(true)
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="key" size={15} />}
                  </span>
                  {t('source.loginButton', '登录')}
                </M3eButton>
              )}
              <M3eButton
                variant="outlined"
                size="small"
                type="button"
                data-tone="neutral"
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onManage?.()
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="settings" size={15} />}
                </span>
                {t('shelf.bookManage', '书籍管理')}
              </M3eButton>
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onRead?.()
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="book" size={15} />}
                </span>
                {t('shelf.readNow', '查看正文')}
              </M3eButton>
            </>
          }
        </div>
      </M3eDialog>

      {loginOpen && (
        <SourceLoginModal
          sourceId={item.sourceId}
          sourceName={source?.name}
          context={{
            book: {
              sourceId: item.sourceId,
              bookUrl: item.bookUrl,
              name,
              author: details?.author || item.author,
              tocUrl: details?.tocUrl || item.tocUrl,
              bookKind: resolvedKind,
              variables: details?.variables ?? parseBookVariables(item.variable),
            },
          }}
          onBookRefresh={refresh => {
            if (refresh.details) {
              detailsRequest.current?.abort()
              setLoading(false)
              setError('')
            }
            setDetails(current => {
              const fresh = refresh.details ?? current
              return (
                fresh && {
                  ...fresh,
                  tocUrl: refresh.tocUrl ?? fresh.tocUrl,
                  lastChapter: refresh.chapters?.at(-1)?.title ?? fresh.lastChapter,
                  variables: refresh.variables ?? fresh.variables,
                }
              )
            })
            if (refresh.chapters || refresh.variables) onShelfChanged()
          }}
          onClose={() => setLoginOpen(false)}
          onToast={toast.show}
        />
      )}
    </>
  )
}
