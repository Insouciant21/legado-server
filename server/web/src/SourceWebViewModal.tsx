import React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api } from './api'
import { Icon } from './icons'
import {
  isBubbleResult,
  mergeBubbleResult,
  readSettingsResultMessage,
  type SettingsPayload,
} from './sourceSettingsResult'

interface SourceWebViewModalProps {
  sourceId: string
  sourceName: string
  startUrl?: string
  onClose: () => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
  onLoggedIn?: () => void
  onSettingsSaved?: () => void
  onImportOnline?: (url: string) => void
  childModalOpen?: boolean
}

type NavState = { list: string[]; index: number }

export const SourceWebViewModal: React.FC<SourceWebViewModalProps> = ({
  sourceId,
  sourceName,
  startUrl: startUrlOverride,
  onClose,
  onToast,
  onLoggedIn,
  onSettingsSaved,
  onImportOnline,
  childModalOpen = false,
}) => {
  const { t } = useTranslation()
  const [token, setToken] = useState('')
  const [startUrl, setStartUrl] = useState('')
  const [navTarget, setNavTarget] = useState('')
  const [inlineKey, setInlineKey] = useState('')
  const [navSeq, setNavSeq] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [nav, setNav] = useState<NavState>({ list: [], index: -1 })
  const [cookieCount, setCookieCount] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [addressDraft, setAddressDraft] = useState('')
  const tokenRef = useRef('')
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const settingsRef = useRef<SettingsPayload | null>(null)
  const bubbleRef = useRef<SettingsPayload | null>(null)
  const resultIdRef = useRef('')
  const savedRef = useRef(false)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onImportOnlineRef = useRef<((url: string) => void) | undefined>(onImportOnline)
  onImportOnlineRef.current = onImportOnline

  const flushSettings = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const settings = mergeBubbleResult(settingsRef.current, bubbleRef.current)
    const currentToken = tokenRef.current
    if (!settings || !currentToken) return
    try {
      await api.saveSourceBrowserResult(sourceId, currentToken, settings, resultIdRef.current)
      if (!savedRef.current) {
        savedRef.current = true
        onToast('书源设置已保存', 'success')
        onSettingsSaved?.()
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '书源设置保存失败', 'error')
    }
  }, [sourceId, onToast, onSettingsSaved])

  const flushRef = useRef(flushSettings)
  flushRef.current = flushSettings

  const scheduleFlush = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => { void flushRef.current() }, 300)
  }, [])

  useEffect(() => {
    let cancelled = false
    const open = async () => {
      try {
        const session = await api.createSourceBrowserSession(sourceId, startUrlOverride)
        if (cancelled) return
        tokenRef.current = session.token
        setToken(session.token)
        setStartUrl(session.startUrl)
        if (session.inlineOnly) {
          const { key } = await api.registerSourceBrowserInline(sourceId, session.token, (startUrlOverride ?? '').trim())
          if (cancelled) return
          setInlineKey(key)
          setAddressDraft('内置页面')
          setNav({ list: ['内置页面'], index: 0 })
        } else {
          setNavTarget(session.startUrl)
          setAddressDraft(session.startUrl)
          setNav({ list: [session.startUrl], index: 0 })
        }
      } catch (err) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : '无法打开内置浏览器')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void open()
    return () => {
      cancelled = true
      void flushRef.current().finally(() => {
        if (tokenRef.current) void api.closeSourceBrowserSession(sourceId, tokenRef.current).catch(() => undefined)
      })
    }
  }, [sourceId, startUrlOverride])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { source?: string; type?: string; url?: string } | null
      if (!data || data.source !== 'legado-webview') return
      if (data.type === 'settings-result') {
        if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
        const parsed = readSettingsResultMessage(data)
        if (!parsed) return
        if (isBubbleResult(parsed.resultId)) bubbleRef.current = parsed.settings
        else settingsRef.current = parsed.settings
        resultIdRef.current = parsed.resultId
        scheduleFlush()
        return
      }
      if (data.type === 'import-online') {
        if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
        const target = typeof data.url === 'string' ? data.url.trim() : ''
        if (!target) return
        onImportOnlineRef.current?.(target)
        return
      }
      if (data.type !== 'navigated') return
      const url = typeof data.url === 'string' ? data.url : ''
      if (!url) return
      setNav(prev => {
        if (prev.list[prev.index] === url) return prev
        const list = prev.list.slice(0, prev.index + 1)
        list.push(url)
        return { list, index: list.length - 1 }
      })
      setAddressDraft(url)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [scheduleFlush])

  const refreshCookies = useCallback(async () => {
    try {
      const result = await api.sourceBrowserCookies(sourceId)
      setCookieCount(result.count)
      return result.count
    } catch {
      return null
    }
  }, [sourceId])

  useEffect(() => {
    if (!token) return
    void refreshCookies()
  }, [token, nav.index, refreshCookies])

  const pageSrc = useMemo(() => {
    if (!token) return ''
    if (inlineKey) return api.sourceBrowserInlineUrl(sourceId, token, inlineKey)
    return navTarget ? api.sourceBrowserPageUrl(sourceId, token, navTarget) : ''
  }, [sourceId, token, navTarget, inlineKey])

  const navigate = useCallback((url: string) => {
    if (!url) return
    setLoading(true)
    setInlineKey('')
    setNavTarget(url)
    setAddressDraft(url)
    setNavSeq(seq => seq + 1)
  }, [])

  const canGoBack = nav.index > 0
  const canGoForward = nav.index >= 0 && nav.index < nav.list.length - 1

  const handleCheckLogin = async () => {
    setBusy(true)
    try {
      await flushRef.current()
      const count = await refreshCookies()
      const status = await api.checkSourceLogin(sourceId)
      if (status.loggedIn) {
        onToast(`登录成功，已捕获 ${count ?? 0} 个域名的 Cookie`, 'success')
        onLoggedIn?.()
        setTimeout(onClose, 600)
      } else {
        onToast(status.message ?? '尚未检测到有效登录凭据，请完成登录后重试', 'info')
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '检查登录状态失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const submitAddress = (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = addressDraft.trim()
    if (!value) return
    navigate(/^https?:\/\//i.test(value) ? value : `https://${value}`)
  }

  return (
    <M3eDialog open className="m3-dialog m3-dialog-xl  " disableClose={childModalOpen} onClosed={onClose}>
      <div slot="header" className="m3-dialog-header-slot">
        {
          <div className="m3-row-wrap m3-gap-1-5">
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={!canGoBack}
              title="后退"
              aria-label="后退"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || !canGoBack) return
                canGoBack && navigate(nav.list[nav.index - 1])
              }}
            >
              <Icon name="arrowLeft" size={16} />
            </M3eIconButton>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={!canGoForward}
              title="前进"
              aria-label="前进"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || !canGoForward) return
                canGoForward && navigate(nav.list[nav.index + 1])
              }}
            >
              <Icon name="arrowRight" size={16} />
            </M3eIconButton>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={!token}
              title="刷新"
              aria-label="刷新"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || !token) return
                setLoading(true)
                setNavSeq(seq => seq + 1)
              }}
            >
              <Icon name="refresh" size={15} />
            </M3eIconButton>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={!startUrl}
              title="回到登录页"
              aria-label="回到登录页"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || !startUrl) return
                navigate(startUrl)
              }}
            >
              <Icon name="home" size={15} />
            </M3eIconButton>
            <form onSubmit={submitAddress} style={{ flex: '1 1 200px', minWidth: 160 }}>
              <M3eTextField
                type="text"
                value={addressDraft}
                placeholder={t('source.browserUrlPlaceholder', '输入网址')}
                onInput={event => setAddressDraft?.((event.currentTarget as M3eTextFieldElement).value)}
                className="m3-text-field m3-mono"
                style={{ width: '100%', fontFamily: 'var(--font-mono)' } as CSSProperties}
                {...({ spellcheck: String(false) } as Record<string, string | undefined>)}
              >
                <span slot="prefix" className="m3-field-prefix-icon">
                  {<Icon name="globe" size={14} />}
                </span>
              </M3eTextField>
            </form>
            {cookieCount !== null && (
              <span className="m3-tag m3-tag-tonal m3-tag-primary">
                <span className="m3-tag-icon">{<Icon name="cookie" size={12} />}</span>
                <span className="m3-tag-label">{cookieCount}</span>
              </span>
            )}
            <M3eIconButton
              variant="standard"
              size="extra-small"
              disabled={!pageSrc}
              title="在新标签页打开"
              aria-label="在新标签页打开"
              className="m3-icon-btn m3-icon-btn-sm"
              onClick={e => {
                if (e.defaultPrevented || !pageSrc) return
                pageSrc && window.open(pageSrc, '_blank', 'noopener,noreferrer')
              }}
            >
              <Icon name="externalLink" size={15} />
            </M3eIconButton>
            <M3eButton
              variant="filled"
              size="extra-small"
              type="button"
              loading={busy}
              disabled={!token}
              className="m3-btn m3-btn-xs"
              onClick={e => {
                if (e.defaultPrevented || !token || busy) return
                handleCheckLogin?.()
              }}
            >
              <M3eLoadingIndicator slot="loading-indicator" />
              <span slot="icon" className="m3-slot-icon">
                {<Icon name="check" size={14} />}
              </span>
              {busy ? '检测中…' : '登录完成'}
            </M3eButton>
            <M3eIconButton
              variant="standard"
              size="extra-small"
              title="关闭"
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
        }
      </div>
      <div className="m3-dialog-body">
        <div
          style={{
            position: 'relative',
            minHeight: 'min(62vh, 560px)',
            borderRadius: 12,
            overflow: 'hidden',
            border: '1px solid var(--md-sys-color-outline-variant)',
          }}
        >
          {error ? (
            <div style={{ padding: 24 }}>
              <div className="m3-card m3-alert-card m3-alert-error">
                <div role="alert" className="m3-alert">
                  <span className="m3-alert-icon">{<Icon name="alert" size={18} />}</span>
                  <div className="m3-alert-body">
                    <div className="m3-alert-title">{'无法打开内置浏览器'}</div>
                    <div className="m3-alert-content">{error}</div>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <>
              {loading && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    zIndex: 2,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    background: 'color-mix(in srgb, var(--legado-surface-elevated) 86%, transparent)',
                  }}
                >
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
                  <span className="m3-body-sm m3-muted">正在打开 {sourceName}…</span>
                </div>
              )}
              {pageSrc && (
                <iframe
                  key={navSeq}
                  ref={iframeRef}
                  title={`${sourceName} 登录`}
                  src={pageSrc}
                  sandbox="allow-forms allow-scripts allow-popups allow-modals allow-downloads"
                  referrerPolicy="no-referrer"
                  onLoad={() => setLoading(false)}
                  style={{
                    width: '100%',
                    height: 'min(62vh, 560px)',
                    border: 0,
                    display: 'block',
                    background: '#fff',
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
    </M3eDialog>
  )
}
