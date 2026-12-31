import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { api, type RssArticleSummary, type RssDebugEvent } from '../../api'
import { Icon } from '../../icons'

type Props = {
  sourceId: string
  sourceName: string
  initialKey?: string
  onClose: () => void
}

export function RssDebugModal({ sourceId, sourceName, initialKey = '', onClose }: Props) {
  const [key, setKey] = useState(initialKey)
  const [runId, setRunId] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [events, setEvents] = useState<RssDebugEvent[]>([])
  const [error, setError] = useState('')
  const esRef = useRef<EventSource | null>(null)
  const runIdRef = useRef<string | null>(null)
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)

  const stopStream = (cancelRemote = false) => {
    reqSeqRef.current += 1
    esRef.current?.close()
    esRef.current = null
    if (cancelRemote && runIdRef.current) {
      const targetRunId = runIdRef.current
      runIdRef.current = null
      void api.cancelRssDebug(targetRunId).catch(() => undefined)
    }
    if (mountedRef.current) {
      setRunning(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
      esRef.current?.close()
      esRef.current = null
      if (runIdRef.current) {
        const targetRunId = runIdRef.current
        runIdRef.current = null
        void api.cancelRssDebug(targetRunId).catch(() => undefined)
      }
    }
  }, [])

  const startDebug = async () => {
    stopStream(true)
    const seq = ++reqSeqRef.current
    setEvents([])
    setError('')
    setRunning(true)
    try {
      const resp = await api.startRssDebug(sourceId, key.trim())
      if (!mountedRef.current || seq !== reqSeqRef.current) {
        void api.cancelRssDebug(resp.runId).catch(() => undefined)
        return
      }
      setRunId(resp.runId)
      runIdRef.current = resp.runId
      const es = new EventSource(api.rssDebugEventsUrl(resp.runId), { withCredentials: true })
      esRef.current = es
      es.addEventListener('debug', ev => {
        if (!mountedRef.current || seq !== reqSeqRef.current) {
          es.close()
          return
        }
        try {
          const parsed = JSON.parse((ev as MessageEvent<string>).data) as RssDebugEvent
          setEvents(prev => (prev.some(item => item.seq === parsed.seq) ? prev : [...prev, parsed]))
          if (parsed.finished) {
            es.close()
            if (esRef.current === es) esRef.current = null
            setRunning(false)
          }
        } catch {
          // ignore malformed event frame
        }
      })
      es.onerror = () => {
        es.close()
        if (esRef.current === es) esRef.current = null
        if (mountedRef.current && seq === reqSeqRef.current) setRunning(false)
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setRunning(false)
      setError(err instanceof Error ? err.message : '启动调试失败')
    }
  }

  const lastWithArticles = [...events].reverse().find(e => (e.previewArticles?.length ?? 0) > 0)
  const previewArticles: RssArticleSummary[] = lastWithArticles?.previewArticles ?? []
  const lastContentSrc = [...events].reverse().find(e => e.contentSrc)?.contentSrc ?? null
  const lastListSrc = [...events].reverse().find(e => e.listSrc)?.listSrc ?? null

  return (
    <M3eDialog
      open
      className="m3-dialog m3-dialog-lg  "
      onClosed={() => {
        stopStream(true)
        onClose()
      }}
    >
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-between m3-gap-2">
            <div className="m3-row">
              <Icon name="bug" size={18} />
              <span className="m3-truncate">调试订阅源 · {sourceName}</span>
            </div>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              aria-label="关闭"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                stopStream(true)
                onClose()
              }}
            >
              <Icon name="close" size={18} />
            </M3eIconButton>
          </div>
        }
      </div>
      <div className="m3-dialog-body">
        <div className="m3-stack">
          <div className="m3-row-wrap m3-gap-2" style={{ alignItems: 'flex-start' }}>
            <M3eTextField
              type="text"
              value={key}
              label="调试入口"
              placeholder="例如：默认 或 https://example.invalid/feed.xml"
              hintText="分类名或指定 URL，留空自动从首分类开始"
              onInput={event => setKey?.((event.currentTarget as M3eTextFieldElement).value)}
              onKeyDown={e => {
                if (e.defaultPrevented) return
                if (e.key === 'Enter' && !running) {
                  e.preventDefault()
                  void startDebug()
                }
              }}
              className="m3-text-field"
              style={Object.assign({ width: '100%' } as CSSProperties, { flex: '1 1 180px', minWidth: 0 })}
            ></M3eTextField>
            {running ? (
              <M3eButton
                variant="outlined"
                size="small"
                type="button"
                data-tone="danger"
                className="m3-btn m3-rss-debug-action-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  stopStream(true)
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="stop" size={15} />}
                </span>
                停止
              </M3eButton>
            ) : (
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn m3-rss-debug-action-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  void startDebug()
                }}
              >
                <span slot="icon" className="m3-slot-icon">
                  {<Icon name="play" size={15} />}
                </span>
                开始调试
              </M3eButton>
            )}
          </div>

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

          <M3eCard
            variant="outlined"
            className="m3-card m3-card-outlined"
            style={{ '--legado-card-padding': '12px', maxHeight: 260, overflowY: 'auto' } as CSSProperties}
          >
            <div className="m3-card-body">
              {events.length === 0 ? (
                <div className="m3-body-sm m3-muted" style={{ padding: '12px 4px' }}>
                  {running ? (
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
                      <span>正在运行调试（任务 {runId}）…</span>
                    </div>
                  ) : (
                    '点击「开始调试」查看分类解析、列表抓取、条目标签与正文提取日志。'
                  )}
                </div>
              ) : (
                <div className="m3-stack m3-gap-1-5">
                  {events.map(ev => (
                    <div key={ev.seq} className="m3-row" style={{ gap: 8, alignItems: 'flex-start' }}>
                      <span
                        className={[
                          'm3-tag',
                          'm3-tag-' + 'tonal',
                          'm3-tag-' + (ev.state < 0 ? 'error' : ev.finished ? 'success' : 'neutral'),
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <span className="m3-tag-label">{ev.stage}</span>
                      </span>
                      <span
                        className="m3-body-xs m3-mono"
                        style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', flex: 1 }}
                      >
                        {ev.message}
                      </span>
                    </div>
                  ))}
                  {running && (
                    <div className="m3-row m3-body-xs m3-muted" style={{ gap: 8, paddingTop: 4 }}>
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
                      <span>持续接收调试事件…</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </M3eCard>

          {previewArticles.length > 0 && (
            <div className="m3-stack m3-gap-1-5">
              <span className="m3-title-sm">列表预览（{previewArticles.length} 条）</span>
              <div className="m3-stack" style={{ gap: 6, maxHeight: 160, overflowY: 'auto' }}>
                {previewArticles.slice(0, 8).map(item => (
                  <M3eCard
                    key={item.id}
                    variant="outlined"
                    className="m3-card m3-card-outlined"
                    style={{ '--legado-card-padding': '8px 10px' } as CSSProperties}
                  >
                    <div className="m3-card-body">
                      <div className="m3-title-sm m3-truncate">{item.title}</div>
                      <div className="m3-body-xs m3-muted m3-mono m3-truncate">{item.link}</div>
                    </div>
                  </M3eCard>
                ))}
              </div>
            </div>
          )}

          {(lastListSrc || lastContentSrc) && (
            <div className="m3-card m3-collapse-card">
              <details className="m3-collapse">
                <summary className="m3-collapse-summary">
                  <span className="m3-collapse-label">{'查看原始抓取片段（调试）'}</span>
                  <span className="m3-collapse-chevron" aria-hidden="true">
                    <Icon name="chevronDown" size={18} />
                  </span>
                </summary>
                <hr className="m3-divider-hr" />
                <div className="m3-collapse-body">
                  <div className="m3-stack m3-gap-2">
                    {lastListSrc && (
                      <pre className="m3-code-block" style={{ maxHeight: 140 }}>
                        {lastListSrc.slice(0, 3000)}
                      </pre>
                    )}
                    {lastContentSrc && (
                      <pre className="m3-code-block" style={{ maxHeight: 140 }}>
                        {lastContentSrc.slice(0, 3000)}
                      </pre>
                    )}
                  </div>
                </div>
              </details>
            </div>
          )}
        </div>
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <M3eButton
            variant="outlined"
            size="small"
            type="button"
            data-tone="neutral"
            className="m3-btn"
            onClick={e => {
              if (e.defaultPrevented) return
              stopStream(true)
              onClose()
            }}
          >
            关闭
          </M3eButton>
        }
      </div>
    </M3eDialog>
  )
}
