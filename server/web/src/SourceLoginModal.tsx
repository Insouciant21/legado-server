import React from 'react'
import { useCallback, useEffect, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { M3eTextarea, type M3eTextareaElement } from '@m3e/react/textarea'
import { api, SourceLoginUiItem, SourceLoginUiResponse } from './api'
import type { SourceLoginBookRefresh, SourceLoginContext } from './api'
import { confirmDialog } from './ConfirmDialog'
import { Icon } from './icons'
import { NetworkImportModal } from './NetworkImportModal'
import { isInlineBrowserTarget } from './sourceSettingsResult'
import { SourceWebViewModal } from './SourceWebViewModal'
import {
  getFlexRowItemStyle,
  mapFlexJustifyContent,
  mapFlexTextAlign,
} from './ui/flexRowUi'

const isBrowserCancellation = (error?: string) =>
  Boolean(error && /(浏览器.*取消|取消.*浏览器)/.test(error))

const isFailureMessage = (message: string) =>
  /(失败|错误|无法|未获取|未登录|已失效|请先登录|取消)/.test(message)

const isHttpUrl = (val?: string | null) =>
  Boolean(val && /^https?:\/\//i.test(val.trim()))

function buildInitialFormData(
  items: SourceLoginUiItem[],
  savedInfo: Record<string, string> | undefined,
): Record<string, string> {
  const next: Record<string, string> = { ...(savedInfo || {}) }
  for (const item of items) {
    const key = item.key || item.name
    if (!key) continue
    const type = (item.type || 'text').toLowerCase()
    if (type === 'button') continue

    const existing = next[key]
    if (existing !== undefined && existing !== '') continue

    if (type === 'toggle' || type === 'select' || type === 'dropdown') {
      const chars = (item.chars ?? []).filter((c): c is string => c !== null)
      const options = chars.length > 0 ? chars : (item.options ?? [])
      const fallback = item.default || options[0] || ''
      next[key] = fallback
    } else if (item.default !== undefined && item.default !== null && existing === undefined) {
      next[key] = item.default
    }
  }
  return next
}

interface SourceLoginModalProps {
  mode?: 'book' | 'rss'
  sourceId: string
  sourceName?: string
  context?: SourceLoginContext
  onBookRefresh?: (refresh: SourceLoginBookRefresh, context: SourceLoginContext) => void
  onClose: () => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export const SourceLoginModal: React.FC<SourceLoginModalProps> = ({
  mode = 'book',
  sourceId,
  sourceName,
  context,
  onBookRefresh,
  onClose,
  onToast,
}) => {
  const isRss = mode === 'rss'
  const [loading, setLoading] = useState(true)
  const [executing, setExecuting] = useState(false)
  const [executingKey, setExecutingKey] = useState<string | null>(null)
  const [uiResponse, setUiResponse] = useState<SourceLoginUiResponse | null>(null)
  const [formData, setFormData] = useState<Record<string, string>>({})
  const [headerEditOpen, setHeaderEditOpen] = useState(false)
  const [headerEditText, setHeaderEditText] = useState('')
  const [cookieModalOpen, setCookieModalOpen] = useState(false)
  const [cookieInputText, setCookieInputText] = useState('')
  const [webViewOpen, setWebViewOpen] = useState(false)
  const [webViewStartUrl, setWebViewStartUrl] = useState<string | undefined>(undefined)
  const [networkImportUrl, setNetworkImportUrl] = useState<string | null>(null)

  const activeRef = useRef(false)
  const formDataRef = useRef<Record<string, string>>({})
  formDataRef.current = formData
  const hasChangeRef = useRef(false)
  const okClosedRef = useRef(false)
  const debounceTimersRef = useRef<Map<string, number>>(new Map())
  const pressTimersRef = useRef<Map<string, { downAt: number; firedLong: boolean; timer: number }>>(new Map())

  const clearAllTimers = useCallback(() => {
    debounceTimersRef.current.forEach(id => window.clearTimeout(id))
    debounceTimersRef.current.clear()
    pressTimersRef.current.forEach(entry => window.clearTimeout(entry.timer))
    pressTimersRef.current.clear()
  }, [])

  const loadLoginUi = useCallback(async () => {
    try {
      setLoading(true)
      const res = isRss
        ? await api.getRssLoginUi(sourceId)
        : await api.getSourceLoginUi(sourceId)
      if (!activeRef.current) return
      setUiResponse(res)
      setHeaderEditText(res.loginHeader || '')
      const initialData = buildInitialFormData(res.loginUi, res.loginInfo)
      setFormData(initialData)
      formDataRef.current = initialData
    } catch (err: unknown) {
      if (!activeRef.current) return
      onToast(err instanceof Error ? err.message : '获取登录界面失败', 'error')
    } finally {
      if (activeRef.current) setLoading(false)
    }
  }, [isRss, sourceId, onToast])

  useEffect(() => {
    activeRef.current = true
    void loadLoginUi()
    return () => {
      activeRef.current = false
      clearAllTimers()
    }
  }, [loadLoginUi, clearAllTimers])

  // 对齐 Android onDismiss：未点确定但修改过输入/toggle/select 时自动持久化 loginInfo
  const handleClose = useCallback(() => {
    clearAllTimers()
    if (!okClosedRef.current && hasChangeRef.current) {
      const latest = formDataRef.current
      if (Object.keys(latest).length > 0) {
        const req = isRss ? api.saveRssLoginInfo(sourceId, latest) : api.saveSourceLoginInfo(sourceId, latest)
        void req.catch(() => undefined)
      }
    }
    onClose()
  }, [clearAllTimers, isRss, onClose, sourceId])

  const openBuiltInBrowser = useCallback((url?: string) => {
    if (isRss) {
      if (url && isHttpUrl(url)) {
        window.open(url, '_blank', 'noopener,noreferrer')
      } else {
        onToast('订阅源暂不支持内置浏览器会话，请直接粘贴 Cookie/登录头', 'info')
      }
      return
    }
    setWebViewStartUrl(url)
    setWebViewOpen(true)
  }, [isRss, onToast])

  const executeAction = useCallback(async (
    action: string,
    isLongClick = false,
    overrideData?: Record<string, string>,
  ) => {
    const payload = overrideData ?? formDataRef.current
    const result = isRss
      ? await api.executeRssLoginAction(sourceId, action, payload, isLongClick)
      : await api.executeSourceLoginAction(sourceId, action, payload, isLongClick, context)
    if (activeRef.current && result.bookRefresh && context) {
      onBookRefresh?.(result.bookRefresh, context)
      result.bookRefresh.errors?.forEach(error => onToast(error, 'error'))
    }
    return result
  }, [isRss, sourceId, context, onBookRefresh, onToast])

  const handleAction = useCallback(async (
    actionCode?: string | null,
    isLongClick = false,
    overrideData?: Record<string, string>,
    actionId?: string,
    useBuiltInForUrl = false,
  ) => {
    if (actionCode === undefined || actionCode === null) return
    const trimmed = actionCode.trim()
    if (!trimmed) return

    if (isHttpUrl(trimmed)) {
      if (useBuiltInForUrl) {
        openBuiltInBrowser(trimmed)
      } else {
        window.open(trimmed, '_blank', 'noopener,noreferrer')
      }
      return
    }

    try {
      setExecuting(true)
      setExecutingKey(actionId ?? trimmed)
      const res = await executeAction(actionCode, isLongClick, overrideData)
      if (!activeRef.current) return

      if (res.error) {
        if (isBrowserCancellation(res.error)) onToast(res.error, 'info')
        else onToast(`书源脚本执行失败：${res.error}`, 'error')
      } else if (res.toastMessages && res.toastMessages.length > 0) {
        res.toastMessages.forEach(msg => onToast(msg, res.success && !isFailureMessage(msg) ? 'success' : 'error'))
      }

      if (res.openUrl) {
        if (isInlineBrowserTarget(res.openUrl) || isHttpUrl(res.openUrl)) {
          openBuiltInBrowser(res.openUrl)
        } else {
          window.open(res.openUrl, '_blank', 'noopener,noreferrer')
        }
      }
      if (res.copyText) {
        await navigator.clipboard.writeText(res.copyText).catch(() => undefined)
        onToast(`已复制到剪贴板: ${res.copyText}`, 'info')
      }
      if (res.updatedLoginInfo) {
        const merged = { ...formDataRef.current, ...res.updatedLoginInfo }
        formDataRef.current = merged
        setFormData(merged)
      }
      if (res.reRenderUi) {
        await loadLoginUi()
      }
    } catch (err: unknown) {
      if (!activeRef.current) return
      onToast(err instanceof Error ? err.message : '执行操作失败', 'error')
    } finally {
      if (activeRef.current) {
        setExecuting(false)
        setExecutingKey(null)
      }
    }
  }, [executeAction, loadLoginUi, onToast, openBuiltInBrowser])

  // 对齐 Android menu_ok：保存 loginInfo 后调用无参 login()，成功无弹窗/刷新需求则关闭
  const handleSaveAndLogin = async () => {
    clearAllTimers()
    const latest = formDataRef.current
    try {
      setExecuting(true)
      setExecutingKey('__login__')
      await (isRss ? api.saveRssLoginInfo(sourceId, latest) : api.saveSourceLoginInfo(sourceId, latest))
      hasChangeRef.current = false
      const res = await executeAction('login', false, latest)
      if (!activeRef.current) return

      if (res.error) {
        if (isBrowserCancellation(res.error)) onToast(res.error, 'info')
        else onToast(`登录出错：${res.error}`, 'error')
        return
      }
      if (res.toastMessages && res.toastMessages.length > 0) {
        res.toastMessages.forEach(msg => onToast(msg, res.success && !isFailureMessage(msg) ? 'success' : 'error'))
      } else {
        onToast('登录成功', 'success')
      }
      if (res.copyText) {
        await navigator.clipboard.writeText(res.copyText).catch(() => undefined)
      }
      if (res.updatedLoginInfo) {
        const merged = { ...formDataRef.current, ...res.updatedLoginInfo }
        formDataRef.current = merged
        setFormData(merged)
      }
      if (res.openUrl) {
        openBuiltInBrowser(res.openUrl)
        return
      }
      if (res.reRenderUi) {
        await loadLoginUi()
        return
      }
      if (res.success && !res.bookRefresh?.errors?.length) {
        okClosedRef.current = true
        onClose()
      }
    } catch (err: unknown) {
      if (!activeRef.current) return
      onToast(err instanceof Error ? err.message : '保存或登录失败', 'error')
    } finally {
      if (activeRef.current) {
        setExecuting(false)
        setExecutingKey(null)
      }
    }
  }

  const updateField = (key: string, nextVal: string, action?: string | null, debounceMs = 0) => {
    const nextData = { ...formDataRef.current, [key]: nextVal }
    formDataRef.current = nextData
    hasChangeRef.current = true
    setFormData(nextData)

    if (!action) return
    if (debounceMs > 0) {
      const prevTimer = debounceTimersRef.current.get(key)
      if (prevTimer) window.clearTimeout(prevTimer)
      const timerId = window.setTimeout(() => {
        debounceTimersRef.current.delete(key)
        void handleAction(action, false, formDataRef.current, `input:${key}`)
      }, debounceMs)
      debounceTimersRef.current.set(key, timerId)
    } else {
      void handleAction(action, false, nextData, `field:${key}`)
    }
  }

  const handleTogglePress = (item: SourceLoginUiItem, key: string, actionId: string, isLongClick: boolean) => {
    const chars = (item.chars ?? []).filter((c): c is string => c !== null)
    const effectiveChars = chars.length > 0 ? chars : ['✓', '✗']
    const current = formDataRef.current[key] || item.default || effectiveChars[0] || ''
    const idx = effectiveChars.indexOf(current)
    const nextChar = effectiveChars[(idx + 1) % effectiveChars.length] ?? ''

    const nextData = { ...formDataRef.current, [key]: nextChar }
    formDataRef.current = nextData
    hasChangeRef.current = true
    setFormData(nextData)

    if (item.action) {
      void handleAction(item.action, isLongClick, nextData, actionId)
    }
  }

  // 对齐 Android 666ms 长按检测（同时兼容桌面右键触发 isLongClick）
  const bindPressHandlers = (id: string, onTrigger: (isLongClick: boolean) => void) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || executing) return
      const existing = pressTimersRef.current.get(id)
      if (existing) window.clearTimeout(existing.timer)
      const entry = {
        downAt: Date.now(),
        firedLong: false,
        timer: window.setTimeout(() => {
          entry.firedLong = true
          pressTimersRef.current.delete(id)
          onTrigger(true)
        }, 666),
      }
      pressTimersRef.current.set(id, entry)
    },
    onPointerUp: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
      if (!entry.firedLong && !executing) {
        onTrigger(false)
      }
    },
    onPointerLeave: () => {
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
    },
    onPointerCancel: () => {
      const entry = pressTimersRef.current.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      pressTimersRef.current.delete(id)
    },
    onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault()
      const entry = pressTimersRef.current.get(id)
      if (entry) {
        window.clearTimeout(entry.timer)
        pressTimersRef.current.delete(id)
      }
      if (!executing) onTrigger(true)
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if ((e.key === 'Enter' || e.key === ' ') && !executing) {
        e.preventDefault()
        onTrigger(false)
      }
    },
  })

  const handleCopyLoginHeader = async () => {
    const header = uiResponse?.loginHeader
    if (!header) {
      onToast('当前书源无登录头', 'info')
      return
    }
    await navigator.clipboard.writeText(header)
    onToast('登录头已复制', 'success')
  }

  const handleSaveHeader = async () => {
    try {
      setExecuting(true)
      await (isRss ? api.saveRssLoginHeader(sourceId, headerEditText.trim()) : api.saveSourceLoginHeader(sourceId, headerEditText.trim()))
      onToast('登录头已保存', 'success')
      setHeaderEditOpen(false)
      await loadLoginUi()
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : '保存登录头失败', 'error')
    } finally {
      setExecuting(false)
    }
  }

  const handleSaveCookie = async () => {
    if (!cookieInputText.trim()) {
      onToast('请输入 Cookie 内容', 'error')
      return
    }
    try {
      setExecuting(true)
      await (isRss ? api.saveRssLoginCookie(sourceId, cookieInputText.trim()) : api.saveSourceCookie(sourceId, cookieInputText.trim()))
      onToast('Cookie 已保存', 'success')
      setCookieModalOpen(false)
      setCookieInputText('')
      await loadLoginUi()
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : '保存 Cookie 失败', 'error')
    } finally {
      setExecuting(false)
    }
  }

  const handleDeleteLoginHeader = async () => {
    const confirmed = await confirmDialog({
      title: '删除登录头',
      message: '确定删除此书源保存的登录头吗？',
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await (isRss ? api.clearRssLoginHeader(sourceId) : api.clearSourceLoginHeader(sourceId))
      onToast('登录头已删除', 'success')
      void loadLoginUi()
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : '删除登录头失败', 'error')
    }
  }

  const handleClearLoginInfo = async () => {
    const confirmed = await confirmDialog({
      title: '清空登录信息',
      message: '确定清空此书源的所有登录输入信息吗？',
      confirmLabel: '清空',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await (isRss ? api.clearRssLoginInfo(sourceId) : api.clearSourceLoginInfo(sourceId))
      hasChangeRef.current = false
      const resetData = uiResponse ? buildInitialFormData(uiResponse.loginUi, {}) : {}
      formDataRef.current = resetData
      setFormData(resetData)
      onToast('登录信息已清空', 'success')
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : '清空登录信息失败', 'error')
    }
  }

  const isUrlLoginSource = isHttpUrl(uiResponse?.loginUrl)
  const isSyntheticUrlOnly = Boolean(
    isUrlLoginSource
    && uiResponse?.loginUi.length === 1
    && uiResponse.loginUi[0].type === 'button'
    && uiResponse.loginUi[0].action === uiResponse.loginUrl,
  )

  const renderControl = (item: SourceLoginUiItem, index: number) => {
    const key = item.key || item.name
    const displayName = item.viewName ?? item.name
    const type = (item.type || 'text').toLowerCase()
    const value = formData[key] ?? ''
    const flexStyle = getFlexRowItemStyle(item.style, type)
    const actionId = `${type}:${key}:${index}`
    const wrapBefore = Boolean(item.style?.layout_wrapBefore)

    const wrapNode = (node: React.ReactNode) => (
      <React.Fragment key={`${key}-${index}`}>
        {wrapBefore && <div className="m3-login-flex-break" aria-hidden="true" />}
        <div className="m3-login-flex-item" style={flexStyle}>
          {node}
        </div>
      </React.Fragment>
    )

    if (type === 'button') {
      const isBusy = executing && executingKey === actionId
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)
      return wrapNode(
        <button
          type="button"
          className="m3-login-fillet-btn"
          style={{ justifyContent }}
          disabled={executing}
          title={displayName}
          {...bindPressHandlers(actionId, isLong => {
            void handleAction(item.action, isLong, undefined, actionId, isSyntheticUrlOnly)
          })}
        >
          {isBusy && (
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
          )}
          <span className="m3-login-fillet-label">{displayName}</span>
        </button>,
      )
    }

    if (type === 'toggle') {
      const chars = (item.chars ?? []).filter((c): c is string => c !== null)
      const effectiveChars = chars.length > 0 ? chars : ['✓', '✗']
      const currentChar = value || item.default || effectiveChars[0] || ''
      const left = item.style?.layout_justifySelf !== 'right'
      const text = left ? `${currentChar}${displayName}` : `${displayName}${currentChar}`
      const isBusy = executing && executingKey === actionId
      const justifyContent = mapFlexJustifyContent(item.style?.layout_justifySelf)

      return wrapNode(
        <button
          type="button"
          className="m3-login-fillet-btn m3-login-toggle-btn"
          style={{ justifyContent }}
          disabled={executing}
          title={text}
          {...bindPressHandlers(actionId, isLong => {
            handleTogglePress(item, key, actionId, isLong)
          })}
        >
          {isBusy && (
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
          )}
          <span className="m3-login-fillet-label">{text}</span>
        </button>,
      )
    }

    if (type === 'select' || type === 'dropdown') {
      const rawChars = (item.chars ?? []).filter((c): c is string => c !== null)
      const options = Array.from(new Set(rawChars.length > 0 ? rawChars : (item.options ?? [])))
      const effectiveValue = value || item.default || options[0] || ''
      return wrapNode(
        <M3eDropdown
          label={displayName}
          value={effectiveValue}
          disabled={executing}
          aria-label={displayName}
          className="m3-select-inner"
          style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
          onChange={e => {
            const value = (e.currentTarget as M3eDropdownElement).value
            const nextValue = typeof value === 'string' ? value : ''
            if (nextValue !== effectiveValue) {
              updateField(key, nextValue, item.action, 0)
            }
          }}
        >
          {(
            options.map(opt => ({ value: opt, label: opt })) as Array<{
              value: string
              label: string
              disabled?: boolean
            }>
          ).map(opt => (
            <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </M3eOption>
          ))}
        </M3eDropdown>,
      )
    }

    if (type === 'label' || type === 'textlabel') {
      return wrapNode(
        <div className="m3-card m3-alert-card m3-alert-info">
          <div role="status" className="m3-alert">
            <div className="m3-alert-body">
              <div className="m3-alert-content">{item.hint || item.default || displayName}</div>
            </div>
          </div>
        </div>,
      )
    }

    const textAlign = mapFlexTextAlign(item.style?.layout_justifySelf)

    return wrapNode(
      <>
        {type === 'password' ? (
          <M3eTextField
            type="password"
            passwordToggle
            showPasswordLabel="显示密码"
            hidePasswordLabel="隐藏密码"
            label={displayName}
            placeholder={item.hint || undefined}
            style={Object.assign({ width: '100%' } as CSSProperties, textAlign ? { textAlign } : undefined)}
            value={value}
            onInput={event => {
              const v = (event.currentTarget as M3eTextFieldElement).value
              updateField(key, v, item.action, 600)
            }}
          ></M3eTextField>
        ) : (
          <M3eTextarea
            autosize
            minRows={1}
            maxRows={5}
            className="m3-text-field m3-text-field-multiline"
            label={displayName}
            placeholder={item.hint || undefined}
            style={Object.assign({ width: '100%' } as CSSProperties, textAlign ? { textAlign } : undefined)}
            value={value}
            onInput={e => {
              const value = (e.currentTarget as M3eTextareaElement).value
              updateField(key, value, item.action, 600)
            }}
          ></M3eTextarea>
        )}
      </>,
    )
  }

  const hasChildModal = headerEditOpen || cookieModalOpen || webViewOpen || networkImportUrl !== null
  const displayName = uiResponse?.sourceName || sourceName
  const hasLoginUi = Boolean(uiResponse?.loginUi && uiResponse.loginUi.length > 0 && !isSyntheticUrlOnly)

  return (
    <>
      <M3eDialog
        open
        className="m3-dialog m3-dialog-lg  "
        disableClose={hasChildModal}
        onClosed={handleClose}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {
            <div className="m3-between" style={{ gap: 8, width: '100%' }}>
              <div className="m3-row m3-flex-1">
                <Icon name="key" size={18} />
                <span className="m3-truncate">{displayName ? `登录 · ${displayName}` : '书源登录'}</span>
              </div>

              <div className="m3-row" style={{ gap: 4, flexShrink: 0 }}>
                {isUrlLoginSource && (
                  <M3eIconButton
                    variant="tonal"
                    size="extra-small"
                    title="用内置浏览器登录"
                    aria-label="用内置浏览器登录"
                    className="m3-icon-btn m3-icon-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      openBuiltInBrowser()
                    }}
                  >
                    <Icon name="globe" size={16} />
                  </M3eIconButton>
                )}
                {hasLoginUi && (
                  <M3eIconButton
                    variant="filled"
                    size="extra-small"
                    disabled={executing || loading || (executing && executingKey === '__login__')}
                    loading={executing && executingKey === '__login__'}
                    title="保存并登录"
                    aria-label="保存并登录"
                    className="m3-icon-btn m3-icon-btn-sm"
                    onClick={e => {
                      if (
                        e.defaultPrevented ||
                        executing ||
                        loading ||
                        (executing && executingKey === '__login__')
                      )
                        return
                      void handleSaveAndLogin()
                    }}
                  >
                    <M3eLoadingIndicator slot="loading-indicator" />
                    <Icon name="check" size={16} />
                  </M3eIconButton>
                )}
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
                          | (HTMLElement & { isOpen?: boolean; show?: (t: HTMLElement) => Promise<void> })
                          | null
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
                        size="extra-small"
                        title="更多选项"
                        aria-label="更多选项"
                        className="m3-icon-btn m3-icon-btn-sm"
                      >
                        <Icon name="more" size={16} />
                      </M3eIconButton>
                    }
                  </span>
                  <M3eMenu positionX="before" positionY="below">
                    {(
                      [
                        ...(!isUrlLoginSource
                          ? [
                              {
                                key: 'browser',
                                label: '内置浏览器登录',
                                icon: <Icon name="globe" size={14} />,
                                onClick: () => openBuiltInBrowser(),
                              },
                            ]
                          : []),
                        {
                          key: 'edit-header',
                          label: '查看 / 编辑登录头',
                          icon: <Icon name="edit" size={14} />,
                          onClick: () => {
                            setHeaderEditText(uiResponse?.loginHeader || '')
                            setHeaderEditOpen(true)
                          },
                        },
                        {
                          key: 'fill-cookie',
                          label: '填入 Cookie',
                          icon: <Icon name="cookie" size={14} />,
                          onClick: () => setCookieModalOpen(true),
                        },
                        ...(uiResponse?.loginHeader
                          ? [
                              {
                                key: 'copy-header',
                                label: '复制登录头',
                                icon: <Icon name="copy" size={14} />,
                                onClick: () => void handleCopyLoginHeader(),
                              },
                            ]
                          : []),
                        {
                          key: 'del-header',
                          label: '删除登录头',
                          icon: <Icon name="trash" size={14} />,
                          danger: true,
                          dividerBefore: true,
                          onClick: () => void handleDeleteLoginHeader(),
                        },
                        {
                          key: 'clear-info',
                          label: '清空登录信息',
                          icon: <Icon name="close" size={14} />,
                          danger: true,
                          onClick: () => void handleClearLoginInfo(),
                        },
                      ] as Array<{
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
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  title="关闭"
                  aria-label="关闭"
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
          {loading ? (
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
              <span className="m3-body-sm m3-muted">加载中…</span>
            </div>
          ) : !hasLoginUi ? (
            <div className="m3-stack m3-gap-3-5">
              {isUrlLoginSource && (
                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  className="m3-btn m3-btn-full"
                  style={{ width: '100%' }}
                  onClick={e => {
                    if (e.defaultPrevented) return
                    openBuiltInBrowser(uiResponse?.loginUrl || undefined)
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="globe" size={16} />}
                  </span>
                  打开登录网页
                </M3eButton>
              )}

              <div className="m3-surface-box m3-stack m3-gap-2-5">
                <div className="m3-row m3-gap-1-5">
                  <Icon name="cookie" size={16} />
                  <span className="m3-title-sm">Cookie / Token</span>
                </div>
                <M3eTextarea
                  rows={5}
                  minRows={5}
                  value={cookieInputText}
                  placeholder="k1=v1; k2=v2 或 Cookie-Editor JSON"
                  onInput={e => {
                    const value = (e.currentTarget as M3eTextareaElement).value
                    setCookieInputText(value)
                  }}
                  className="m3-text-field m3-text-field-multiline m3-mono"
                  style={{ width: '100%', fontFamily: 'var(--font-mono)' } as CSSProperties}
                ></M3eTextarea>
                <div className="m3-between">
                  <div>
                    {uiResponse?.loginHeader && (
                      <M3eButton
                        variant="text"
                        size="extra-small"
                        type="button"
                        data-tone="danger"
                        className="m3-btn m3-btn-xs"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          void handleDeleteLoginHeader()
                        }}
                      >
                        <span slot="icon" className="m3-slot-icon">
                          {<Icon name="trash" size={14} />}
                        </span>
                        清除登录头
                      </M3eButton>
                    )}
                  </div>
                  <M3eButton
                    variant="filled"
                    size="small"
                    type="button"
                    loading={executing}
                    disabled={!cookieInputText.trim()}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented || !cookieInputText.trim() || executing) return
                      void handleSaveCookie()
                    }}
                  >
                    <M3eLoadingIndicator slot="loading-indicator" />
                    保存 Cookie
                  </M3eButton>
                </div>
              </div>

              {uiResponse?.loginHeader && (
                <div className="m3-card m3-alert-card m3-alert-success">
                  <div role="status" className="m3-alert">
                    <span className="m3-alert-icon">{<Icon name="checkCircle" size={18} />}</span>
                    <div className="m3-alert-body">
                      <div className="m3-alert-title">{'已保存登录头'}</div>
                      <div className="m3-alert-content">
                        <div
                          className="m3-mono m3-body-xs"
                          style={{ wordBreak: 'break-all', maxHeight: 72, overflowY: 'auto' }}
                        >
                          {uiResponse.loginHeader}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <form
              onSubmit={e => {
                e.preventDefault()
                void handleSaveAndLogin()
              }}
            >
              <div className="m3-login-flexbox">
                {uiResponse!.loginUi.map((item, idx) => renderControl(item, idx))}
              </div>
            </form>
          )}
        </div>
      </M3eDialog>

      <M3eDialog
        open={headerEditOpen}
        className="m3-dialog m3-dialog-md  "
        onClosed={() => {
          if (headerEditOpen) (() => setHeaderEditOpen(false))()
        }}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {'编辑登录头'}
        </div>
        <div className="m3-dialog-body">
          <M3eTextarea
            rows={6}
            minRows={6}
            value={headerEditText}
            placeholder={'{"Authorization": "Bearer ...", "Cookie": "..."}'}
            onInput={e => {
              const value = (e.currentTarget as M3eTextareaElement).value
              setHeaderEditText(value)
            }}
            className="m3-text-field m3-text-field-multiline m3-mono"
            style={{ width: '100%', fontFamily: 'var(--font-mono)' } as CSSProperties}
          ></M3eTextarea>
        </div>
        <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
          {
            <>
              <M3eButton
                variant="outlined"
                size="small"
                type="button"
                data-tone="neutral"
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setHeaderEditOpen(false)
                }}
              >
                取消
              </M3eButton>
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={executing}
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented || executing) return
                  void handleSaveHeader()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                保存
              </M3eButton>
            </>
          }
        </div>
      </M3eDialog>

      <M3eDialog
        open={cookieModalOpen}
        className="m3-dialog m3-dialog-md  "
        onClosed={() => {
          if (cookieModalOpen) (() => setCookieModalOpen(false))()
        }}
      >
        <div slot="header" className="m3-dialog-header-slot">
          {'填入 Cookie'}
        </div>
        <div className="m3-dialog-body">
          <M3eTextarea
            rows={5}
            minRows={5}
            value={cookieInputText}
            placeholder="token=xxxx; uid=12345; session=yyyy"
            onInput={e => {
              const value = (e.currentTarget as M3eTextareaElement).value
              setCookieInputText(value)
            }}
            className="m3-text-field m3-text-field-multiline m3-mono"
            style={{ width: '100%', fontFamily: 'var(--font-mono)' } as CSSProperties}
          ></M3eTextarea>
        </div>
        <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
          {
            <>
              <M3eButton
                variant="outlined"
                size="small"
                type="button"
                data-tone="neutral"
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setCookieModalOpen(false)
                }}
              >
                取消
              </M3eButton>
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                loading={executing}
                className="m3-btn"
                onClick={e => {
                  if (e.defaultPrevented || executing) return
                  void handleSaveCookie()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                保存
              </M3eButton>
            </>
          }
        </div>
      </M3eDialog>

      {webViewOpen && (
        <SourceWebViewModal
          sourceId={sourceId}
          sourceName={displayName || sourceId}
          startUrl={webViewStartUrl}
          childModalOpen={networkImportUrl !== null}
          onClose={() => setWebViewOpen(false)}
          onToast={onToast}
          onSettingsSaved={() => void loadLoginUi()}
          onLoggedIn={() => void loadLoginUi()}
          onImportOnline={url => setNetworkImportUrl(url)}
        />
      )}

      {networkImportUrl !== null && (
        <NetworkImportModal
          initialUrl={networkImportUrl}
          onClose={() => setNetworkImportUrl(null)}
          onImported={() => void loadLoginUi()}
          onToast={onToast}
        />
      )}
    </>
  )
}
