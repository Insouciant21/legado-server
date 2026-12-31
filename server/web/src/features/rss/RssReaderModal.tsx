import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { M3eDropdown, type M3eDropdownElement } from '../../Dropdown'
import { api, type RssArticleContentResponse } from '../../api'
import { Icon } from '../../icons'
import { toast } from '../../Toast'

type Props = {
  sourceId: string
  articleId?: string
  starId?: string
  titleHint?: string
  onClose: () => void
  onStarChanged?: () => void
  onMarkedRead?: (articleId: string) => void
  onPrevArticle?: () => void
  onNextArticle?: () => void
  hasPrev?: boolean
  hasNext?: boolean
}

const DEFAULT_STAR_GROUP = '默认分组'
const CUSTOM_GROUP_SENTINEL = '__custom__'

function safeExternalHttpUrl(url?: string | null): string | null {
  const trimmed = url?.trim() ?? ''
  if (!trimmed) return null
  return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

export function RssReaderModal({
  sourceId,
  articleId,
  starId,
  titleHint,
  onClose,
  onStarChanged,
  onMarkedRead,
  onPrevArticle,
  onNextArticle,
  hasPrev = false,
  hasNext = false,
}: Props) {
  const isStarMode = Boolean(starId)
  const [loading, setLoading] = useState(true)
  const [busyStar, setBusyStar] = useState(false)
  const [error, setError] = useState('')
  const [content, setContent] = useState<RssArticleContentResponse | null>(null)
  const [starGroupChoice, setStarGroupChoice] = useState(DEFAULT_STAR_GROUP)
  const [customGroup, setCustomGroup] = useState('')
  const [groupOptions, setGroupOptions] = useState<string[]>([DEFAULT_STAR_GROUP])
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  const loadStarGroups = useCallback(async () => {
    try {
      const groups = await api.rssStarGroups()
      if (!mountedRef.current) return
      const names = new Set<string>([DEFAULT_STAR_GROUP])
      for (const g of groups) {
        if (g.name.trim()) names.add(g.name.trim())
      }
      setGroupOptions(Array.from(names))
    } catch {
      // ignore group list failure
    }
  }, [])

  const loadContent = useCallback(async (forceRefresh = false) => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setBusyStar(false)
    setError('')
    setContent(null)
    try {
      const data = isStarMode && starId
        ? await api.rssStarContent(starId)
        : await api.rssArticleContent(sourceId, articleId ?? '', { refresh: forceRefresh, markRead: true })
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setContent(data)
      if (data.starGroup?.trim()) {
        setStarGroupChoice(data.starGroup.trim())
      }
      if (!isStarMode && articleId) {
        onMarkedRead?.(articleId)
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setError(err instanceof Error ? err.message : '加载订阅正文失败')
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }, [articleId, isStarMode, onMarkedRead, sourceId, starId])

  useEffect(() => {
    void loadStarGroups()
    void loadContent(false)
  }, [loadContent, loadStarGroups])

  const resolvedGroup = starGroupChoice === CUSTOM_GROUP_SENTINEL
    ? (customGroup.trim() || DEFAULT_STAR_GROUP)
    : (starGroupChoice.trim() || DEFAULT_STAR_GROUP)

  const handleToggleStar = async () => {
    if (!content || loading) return
    const actionSeq = reqSeqRef.current
    const targetArticleId = articleId
    setBusyStar(true)
    try {
      if (content.isStarred && content.starId) {
        await api.deleteRssStar(content.starId)
        if (!mountedRef.current || actionSeq !== reqSeqRef.current) return
        setContent(prev => prev ? { ...prev, isStarred: false, starId: null } : prev)
        toast.success('已取消收藏')
        onStarChanged?.()
      } else if (!isStarMode && targetArticleId) {
        const created = await api.createRssStar({
          sourceId,
          articleId: targetArticleId,
          title: content.title,
          group: resolvedGroup,
        })
        if (!mountedRef.current || actionSeq !== reqSeqRef.current) return
        setContent(prev => prev ? {
          ...prev,
          isStarred: true,
          starId: created.id,
          starGroup: created.group,
        } : prev)
        toast.success(`已收藏到「${created.group}」`)
        void loadStarGroups()
        onStarChanged?.()
      }
    } catch (err) {
      if (!mountedRef.current || actionSeq !== reqSeqRef.current) return
      toast.error(err instanceof Error ? err.message : '收藏操作失败')
    } finally {
      if (mountedRef.current && actionSeq === reqSeqRef.current) {
        setBusyStar(false)
      }
    }
  }

  const handleUpdateStarGroup = async (nextChoice: string) => {
    setStarGroupChoice(nextChoice)
    if (nextChoice === CUSTOM_GROUP_SENTINEL) return
    if (content?.isStarred && content.starId && !loading) {
      const actionSeq = reqSeqRef.current
      try {
        const updated = await api.updateRssStar(content.starId, { group: nextChoice })
        if (!mountedRef.current || actionSeq !== reqSeqRef.current) return
        setContent(prev => prev ? { ...prev, starGroup: updated.group } : prev)
        toast.success(`已移动到「${updated.group}」`)
        onStarChanged?.()
      } catch (err) {
        if (!mountedRef.current || actionSeq !== reqSeqRef.current) return
        toast.error(err instanceof Error ? err.message : '移动分组失败')
      }
    }
  }

  const handleApplyCustomGroup = async () => {
    if (loading) return
    const trimmed = customGroup.trim()
    if (!trimmed) return
    if (!groupOptions.includes(trimmed)) {
      setGroupOptions(prev => [...prev, trimmed])
    }
    setStarGroupChoice(trimmed)
    setCustomGroup('')
    if (content?.isStarred && content.starId) {
      await handleUpdateStarGroup(trimmed)
    }
  }

  const safeLink = safeExternalHttpUrl(content?.link)
  const mediaSrc = content?.mediaProxyUrl || safeExternalHttpUrl(content?.mediaUrl) || ''

  return (
    <M3eDialog open className="m3-dialog m3-dialog-lg  " onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between" style={{ gap: 8, alignItems: 'flex-start' }}>
            <div className="m3-stack" style={{ gap: 4, flex: 1, minWidth: 0 }}>
              <div className="m3-title-md" style={{ wordBreak: 'break-word' }}>
                {content?.title || titleHint || '订阅正文'}
              </div>
              {(content?.origin || content?.pubDate || content?.sort) && (
                <div className="m3-row-wrap m3-body-xs m3-muted">
                  {content.sort && (
                    <span className="m3-tag m3-tag-tonal m3-tag-neutral">
                      <span className="m3-tag-label">{content.sort}</span>
                    </span>
                  )}
                  {content.pubDate && <span>{content.pubDate}</span>}
                  {content.origin && (
                    <span className="m3-mono m3-truncate" style={{ maxWidth: 260 }}>
                      {content.origin}
                    </span>
                  )}
                </div>
              )}
            </div>
            <div className="m3-row" style={{ gap: 4, flexShrink: 0 }}>
              {!isStarMode && (
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  disabled={loading}
                  title="重新抓取正文"
                  aria-label="重新抓取正文"
                  className="m3-icon-btn m3-icon-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || loading) return
                    void loadContent(true)
                  }}
                >
                  <Icon name="refresh" size={17} />
                </M3eIconButton>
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
        <div className="m3-stack">
          {content && (
            <div
              className="m3-between"
              style={{
                flexWrap: 'wrap',
                gap: 8,
                padding: '8px 10px',
                borderRadius: 12,
                background: 'var(--md-sys-color-surface-container-low)',
              }}
            >
              <div className="m3-row m3-wrap">
                <M3eDropdown
                  label="收藏分组"
                  value={
                    groupOptions.includes(starGroupChoice) || starGroupChoice === CUSTOM_GROUP_SENTINEL
                      ? starGroupChoice
                      : DEFAULT_STAR_GROUP
                  }
                  aria-label="收藏分组"
                  hideSubscript="always"
                  className="m3-select-inner"
                  style={Object.assign({ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties, {
                    minWidth: 170,
                  })}
                  onChange={e => {
                    const value = (e.currentTarget as M3eDropdownElement).value
                    const nextValue = typeof value === 'string' ? value : ''
                    if (
                      nextValue !==
                      (groupOptions.includes(starGroupChoice) || starGroupChoice === CUSTOM_GROUP_SENTINEL
                        ? starGroupChoice
                        : DEFAULT_STAR_GROUP)
                    ) {
                      void handleUpdateStarGroup(nextValue)
                    }
                  }}
                >
                  {(
                    [
                      ...groupOptions.map(name => ({ value: name, label: name })),
                      { value: CUSTOM_GROUP_SENTINEL, label: '+ 新建分组…' },
                    ] as Array<{ value: string; label: string; disabled?: boolean }>
                  ).map(opt => (
                    <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </M3eOption>
                  ))}
                </M3eDropdown>
                {starGroupChoice === CUSTOM_GROUP_SENTINEL && (
                  <div className="m3-row m3-gap-1-5">
                    <M3eTextField
                      type="text"
                      value={customGroup}
                      placeholder="输入分组名"
                      hideSubscript="always"
                      onInput={event => setCustomGroup?.((event.currentTarget as M3eTextFieldElement).value)}
                      className="m3-text-field"
                      style={Object.assign({ width: '100%' } as CSSProperties, { width: 140 })}
                    ></M3eTextField>
                    <M3eButton
                      variant="tonal"
                      size="extra-small"
                      type="button"
                      className="m3-btn m3-btn-xs"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        void handleApplyCustomGroup()
                      }}
                    >
                      确定
                    </M3eButton>
                  </div>
                )}
              </div>
              <M3eButton
                variant={content.isStarred ? 'tonal' : 'outlined'}
                size="extra-small"
                type="button"
                loading={busyStar}
                disabled={loading}
                data-tone={content.isStarred ? 'primary' : 'neutral'}
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || loading || busyStar) return
                  void handleToggleStar()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="star" size={14} />}
                </span>
                {content.isStarred ? '已收藏（取消）' : '加入收藏'}
              </M3eButton>
            </div>
          )}

          {loading ? (
            <div className="m3-empty-state" style={{ minHeight: 260 }}>
              <div className="m3-row m3-gap-2-5">
                <M3eLoadingIndicator
                  variant="uncontained"
                  aria-label="Loading"
                  className="m3-loading-indicator"
                  style={
                    {
                      '--m3e-loading-indicator-active-indicator-size': '20px',
                      '--m3e-loading-indicator-container-size': '20px',
                      width: '20px',
                      height: '20px',
                      flexShrink: 0,
                    } as CSSProperties
                  }
                />
                <span className="m3-body-sm m3-muted">正在解析文章内容…</span>
              </div>
            </div>
          ) : error ? (
            <div className="m3-card m3-alert-card m3-alert-error">
              <div role="alert" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-content">
                    <div className="m3-stack m3-gap-2">
                      <span>{error}</span>
                      <div>
                        <M3eButton
                          variant="tonal"
                          size="extra-small"
                          type="button"
                          className="m3-btn m3-btn-xs"
                          onClick={e => {
                            if (e.defaultPrevented) return
                            void loadContent(true)
                          }}
                        >
                          重试
                        </M3eButton>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : content?.degradedReason && content.renderMode !== 'external_only' ? (
            <div className="m3-card m3-alert-card m3-alert-warning">
              <div role="status" className="m3-alert">
                <span className="m3-alert-icon">{<Icon name="alert" size={16} />}</span>
                <div className="m3-alert-body">
                  <div className="m3-alert-content">{content.degradedReason}</div>
                </div>
              </div>
            </div>
          ) : null}

          {!loading &&
            !error &&
            content &&
            (content.renderMode === 'media_image' ? (
              <div className="m3-rss-media-wrap">
                {mediaSrc ? (
                  <img
                    src={mediaSrc}
                    alt={content.title}
                    className="m3-rss-media-img"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="m3-card m3-alert-card m3-alert-info">
                    <div role="status" className="m3-alert">
                      <div className="m3-alert-body">
                        <div className="m3-alert-content">
                          未找到可显示的图片资源，可点击上方“打开原文”查看。
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : content.renderMode === 'media_video' ? (
              <div className="m3-rss-media-wrap">
                {mediaSrc ? (
                  <video controls preload="metadata" src={mediaSrc} className="m3-rss-media-video" />
                ) : (
                  <div className="m3-card m3-alert-card m3-alert-info">
                    <div role="status" className="m3-alert">
                      <div className="m3-alert-body">
                        <div className="m3-alert-content">
                          未找到可播放的视频流，可点击上方“打开原文”查看。
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : content.renderMode === 'external_only' ? (
              <div className="m3-card m3-alert-card m3-alert-info">
                <div role="status" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="externalLink" size={18} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-title">{'需在外部页面查看'}</div>
                    <div className="m3-alert-content">
                      <div className="m3-stack m3-gap-2-5">
                        <span className="m3-body-sm">
                          {content.degradedReason || '该订阅条目需要执行网页脚本或仅提供外部原文链接。'}
                        </span>
                        {safeLink && (
                          <div>
                            <M3eButton
                              variant="filled"
                              size="small"
                              type="button"
                              className="m3-btn m3-btn-sm"
                              onClick={e => {
                                if (e.defaultPrevented) return
                                window.open(safeLink, '_blank', 'noopener,noreferrer')
                              }}
                            >
                              <span slot="icon" className="m3-slot-icon">
                                {<Icon name="externalLink" size={15} />}
                              </span>
                              在浏览器中打开原文
                            </M3eButton>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <iframe
                className="m3-rss-reader-frame"
                title={content.title}
                sandbox="allow-popups"
                referrerPolicy="no-referrer"
                srcDoc={content.sanitizedHtml || ''}
              />
            ))}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <div className="m3-between" style={{ width: '100%', flexWrap: 'wrap', gap: 8 }}>
            <div className="m3-row m3-gap-1-5">
              {!isStarMode && (
                <>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    disabled={!hasPrev}
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented || !hasPrev) return
                      onPrevArticle?.()
                    }}
                  >
                    <Icon name="arrowLeft" size={14} /> 上一篇
                  </M3eButton>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    disabled={!hasNext}
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented || !hasNext) return
                      onNextArticle?.()
                    }}
                  >
                    下一篇 <Icon name="arrowRight" size={14} />
                  </M3eButton>
                </>
              )}
            </div>
            <div className="m3-row m3-wrap">
              {safeLink && (
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  type="button"
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    window.open(safeLink, '_blank', 'noopener,noreferrer')
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="externalLink" size={14} />}
                  </span>
                  打开原文
                </M3eButton>
              )}
              <M3eButton
                variant="filled"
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
            </div>
          </div>
        }
      </div>
    </M3eDialog>
  )
}
