import { M3eIcon } from '@m3e/react/icon'
import * as React from 'react'
import { M3eBadge } from '@m3e/react/badge'
import { M3eCallout } from '@m3e/react/callout'
import { useId, useEffect, useMemo, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenuTrigger, M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { M3eTextarea, type M3eTextareaElement } from '@m3e/react/textarea'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { api, type RssSourceDetail } from '../../api'
import { confirmDialog } from '../../ConfirmDialog'
import { StatusPill } from '../../ui/EntityPrimitives'
import '../../icons'
import { SourceLoginModal } from '../../SourceLoginModal'
import { toast } from '../../Toast'

import { RssDebugModal } from './RssDebugModal'
import { openMenuOnArrowDown } from '../../ui/menuKeyboard'

type Props = {
  detail: RssSourceDetail | null
  creating: boolean
  listCollapsed?: boolean
  onToggleList?: () => void
  onBack?: () => void
  onSaved: (saved: RssSourceDetail) => void
  onDeleted: (id: string) => void
  onRefreshOrder: () => void
  onDirtyChange?: (dirty: boolean) => void
}

type EditorTab = 'basic' | 'list' | 'content' | 'json'

const DEFAULT_TEMPLATE: Record<string, unknown> = {
  sourceName: '',
  sourceUrl: '',
  sourceGroup: '',
  sourceIcon: '',
  enabled: true,
  singleUrl: false,
  type: 0,
  articleStyle: 0,
  enabledCookieJar: true,
  sortUrl: '',
  ruleArticles: '',
  ruleNextPage: '',
  ruleTitle: '',
  rulePubDate: '',
  ruleDescription: '',
  ruleImage: '',
  ruleLink: '',
  ruleContent: '',
  enableJs: true,
  loadWithBaseUrl: true,
  customOrder: 0,
}

function parseObject(jsonText: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(jsonText) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export function RssSourceEditor({
  detail,
  creating,
  listCollapsed = false,
  onToggleList,
  onBack,
  onSaved,
  onDeleted,
  onRefreshOrder,
  onDirtyChange,
  inDialog,
  onCloseDialog,
}: Props & { inDialog?: boolean; onCloseDialog?: () => void }) {
  const menuId = useId()
  const initialJson = useMemo(() => {
    if (creating) return JSON.stringify(DEFAULT_TEMPLATE, null, 2)
    if (!detail?.json) return '{}'
    try {
      return JSON.stringify(JSON.parse(detail.json), null, 2)
    } catch {
      return detail.json
    }
  }, [creating, detail?.json])

  const [tab, setTab] = useState<EditorTab>('basic')
  const [jsonText, setJsonText] = useState(initialJson)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(true)
  const dirtyCheckRef = React.useRef(false)
  const dirtyLiveRef = React.useRef(false)
  const savedCloseRef = React.useRef(false)
  const dialogElRef = React.useRef<HTMLElement | null>(null)
  const pendingCloseResultRef = React.useRef<{ saved?: RssSourceDetail; deletedId?: string } | null>(null)
  const closeEditorDialogNow = React.useCallback(() => {
    savedCloseRef.current = true
    dirtyLiveRef.current = false
    setDialogOpen(false)
    const host = dialogElRef.current as unknown as { hide?: () => Promise<void> } | null
    if (host && typeof host.hide === 'function') void host.hide()
  }, [])
  const [validating, setValidating] = useState(false)
  const [validationMsg, setValidationMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)
  const [varOpen, setVarOpen] = useState(false)
  const [varText, setVarText] = useState('')
  const [varComment, setVarComment] = useState<string | null>(null)
  const [varBusy, setVarBusy] = useState(false)

  useEffect(() => {
    setJsonText(initialJson)
    setDirty(false)
    setValidationMsg(null)
    onDirtyChange?.(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.id, detail?.version, creating])

  const parsedObj = useMemo(() => parseObject(jsonText), [jsonText])

  const updateJson = (next: string) => {
    setJsonText(next)
    setDirty(true)
    onDirtyChange?.(true)
  }

  const setField = (key: string, value: unknown) => {
    const base = parseObject(jsonText) ?? { ...DEFAULT_TEMPLATE }
    const next = { ...base }
    if (value === '' || value === undefined || value === null) {
      delete next[key]
    } else {
      next[key] = value
    }
    updateJson(JSON.stringify(next, null, 2))
  }

  const getStr = (key: string, altKey?: string): string => {
    if (!parsedObj) return ''
    const v = parsedObj[key] ?? (altKey ? parsedObj[altKey] : undefined)
    return typeof v === 'string' ? v : v !== undefined && v !== null ? String(v) : ''
  }

  const getBool = (key: string, fallback = false): boolean => {
    if (!parsedObj) return fallback
    const v = parsedObj[key]
    return typeof v === 'boolean' ? v : fallback
  }

  const getIntStr = (key: string, fallback: number): string => {
    if (!parsedObj) return String(fallback)
    const v = parsedObj[key]
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? String(Math.trunc(n)) : String(fallback)
  }

  const handleValidate = async () => {
    setValidating(true)
    try {
      const res = await api.validateRssSource(jsonText)
      if (res.valid) {
        setValidationMsg({ ok: true, text: '格式校验通过' })
        toast.success('订阅源格式校验通过')
      } else {
        const msg = res.errors.join('；') || '校验失败'
        setValidationMsg({ ok: false, text: msg })
        toast.error(msg)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '校验失败'
      setValidationMsg({ ok: false, text: msg })
      toast.error(msg)
    } finally {
      setValidating(false)
    }
  }

  const handleFormatJson = () => {
    const obj = parseObject(jsonText)
    if (!obj) {
      toast.error('当前 JSON 语法无效，无法格式化')
      return
    }
    updateJson(JSON.stringify(obj, null, 2))
  }

  const handleSave = async (): Promise<RssSourceDetail | null> => {
    setSaving(true)
    try {
      const saved = creating || !detail
        ? await api.createRssSource(jsonText)
        : await api.updateRssSource(detail.id, jsonText, detail.version)
      dirtyLiveRef.current = false
      setDirty(false)
      onDirtyChange?.(false)
      setValidationMsg(null)
      toast.success(creating ? '已新建订阅源' : '已保存订阅源')
      if (!inDialog) onSaved(saved)
      return saved
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败')
      return null
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!detail) return
    const confirmed = await confirmDialog({
      title: '删除订阅源',
      message: `确定删除订阅源「${detail.sourceName}」吗？关联的文章缓存也会清理（收藏记录保留）。`,
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.deleteRssSource(detail.id)
      toast.success('已删除订阅源')
      if (inDialog) {
        pendingCloseResultRef.current = { deletedId: detail.id }
        closeEditorDialogNow()
      } else {
        onDeleted(detail.id)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败')
    }
  }

  const handleMoveOrder = async (direction: 'top' | 'bottom') => {
    if (!detail) return
    try {
      if (direction === 'top') await api.topRssSource(detail.id)
      else await api.bottomRssSource(detail.id)
      toast.success(direction === 'top' ? '已置顶' : '已置底')
      onRefreshOrder()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '排序操作失败')
    }
  }

  const openVariableDialog = async () => {
    if (!detail) return
    setVarOpen(true)
    setVarBusy(true)
    try {
      const resp = await api.getRssVariable(detail.id)
      setVarText(resp.variable ?? '')
      setVarComment(resp.comment ?? null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '读取源变量失败')
    } finally {
      setVarBusy(false)
    }
  }

  const saveVariable = async () => {
    if (!detail) return
    setVarBusy(true)
    try {
      await api.saveRssVariable(detail.id, varText.trim() ? varText : null)
      toast.success('已保存订阅源变量')
      setVarOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存失败')
    } finally {
      setVarBusy(false)
    }
  }

  const title = creating ? '新建订阅源' : (getStr('sourceName') || detail?.sourceName || '未命名订阅源')

  const requestDialogClose = async () => {
    if (dirtyCheckRef.current || savedCloseRef.current || saving) return
    if (dirtyLiveRef.current) {
      dirtyCheckRef.current = true
      let ok = false
      try {
        ok = await confirmDialog({
          title: '放弃未保存修改',
          message: '当前订阅源有未保存的修改，确定放弃吗？',
          confirmLabel: '放弃',
          tone: 'danger',
        })
      } finally {
        dirtyCheckRef.current = false
      }
      if (!ok) return
    }
    savedCloseRef.current = true
    dirtyLiveRef.current = false
    setDirty(false)
    onDirtyChange?.(false)
    closeEditorDialogNow()
  }

  dirtyLiveRef.current = dirty

  if (inDialog) {
    return (
      <>
        <M3eDialog
          open={dialogOpen}
          dismissible
          closeLabel="关闭"
          className="lgw-dialog lgw-dialog-xl"
          data-rss-editor-dialog="true"
          ref={el => { dialogElRef.current = el as unknown as HTMLElement | null }}
          onClosing={event => {
            if (savedCloseRef.current) return
            event.preventDefault()
            void requestDialogClose()
          }}
          onClosed={() => {
            const res = pendingCloseResultRef.current
            pendingCloseResultRef.current = null
            if (res?.saved) onSaved(res.saved)
            if (res?.deletedId) onDeleted(res.deletedId)
            onCloseDialog?.()
          }}
        >
          <span slot="header">
            <span className="lgw-dialog-title-row">
              <span className="m3-truncate">{title}</span>
              {dirty ? <StatusPill tone="warn">未保存</StatusPill> : null}
              {detail ? (
                <StatusPill tone={detail.enabled ? 'on' : 'off'}>{detail.enabled ? '启用' : '停用'}</StatusPill>
              ) : null}
            </span>
          </span>
          <div className="lgw-dialog-body">
            <span className="m3-body-xs m3-muted m3-mono m3-truncate">
              {detail?.sourceUrl || '填写 sourceUrl 作为订阅源地址'}
            </span>
          {validationMsg && (
            <M3eCallout variant={validationMsg.ok ? 'secondary' : 'error'} role={validationMsg.ok ? 'status' : 'alert'}>
              {validationMsg.text}
            </M3eCallout>
          )}

<div className="m3-tabs-wrap">
  <M3eTabs className="m3-tabs" variant="primary" stretch={false}>
    {(
      [
        { value: 'basic', label: '基本设置' },
        { value: 'list', label: '分类与列表规则' },
        { value: 'content', label: '正文、样式与登录' },
        { value: 'json', label: 'JSON 原文' },
      ] as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
    ).map(tabItem => (
      <M3eTab
        key={tabItem.value}
        selected={tabItem.value === tab}
        onClick={() => {
          if (tabItem.value !== tab) {
            setTab((tabItem.value as EditorTab) || 'basic')
          }
        }}
      >
        {tabItem.icon ? (
          <span slot="icon" className="m3-tab-icon">
            {tabItem.icon}
          </span>
        ) : null}
        {tabItem.label}
        {typeof tabItem.badge === 'number' && tabItem.badge > 0 ? (
          <M3eBadge className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</M3eBadge>
        ) : null}
      </M3eTab>
    ))}
  </M3eTabs>
</div>

{!parsedObj && tab !== 'json' && (
  <M3eCallout variant="tertiary" role="status">
    <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
    当前 JSON 原文无法解析，请切换到“JSON 原文”修复语法后再切回表单模式。
  </M3eCallout>
)}

{tab === 'basic' && parsedObj && (
  <div className="m3-stack">
    <div className="m3-source-field-grid">
      <M3eTextField
        type="text"
        value={getStr('sourceName')}
        label="订阅源名称 (sourceName)"
        required
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('sourceName', v)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
      ></M3eTextField>
      <M3eTextField
        type="text"
        value={getStr('sourceUrl')}
        label="订阅源地址 / 唯一键 (sourceUrl)"
        required
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('sourceUrl', v)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
      ></M3eTextField>
      <M3eTextField
        type="text"
        value={getStr('sourceGroup', 'group')}
        label="分组 (sourceGroup)"
        placeholder="多个分组可用逗号分隔"
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('sourceGroup', v)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
      ></M3eTextField>
      <M3eTextField
        type="text"
        value={getStr('sourceIcon')}
        label="图标地址 (sourceIcon)"
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('sourceIcon', v)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
      ></M3eTextField>
      <M3eDropdown floatLabel="always"
        label="订阅类型 (type)"
        value={getIntStr('type', 0)}
        aria-label="订阅类型 (type)"
        className="m3-select-inner"
        style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
        onChange={e => {
          const value = (e.currentTarget as M3eDropdownElement).value
          const nextValue = typeof value === 'string' ? value : ''
          if (nextValue !== getIntStr('type', 0)) {
            setField('type', Number(nextValue))
          }
        }}
      >
        {(
          [
            { value: '0', label: '0 · 文章列表' },
            { value: '1', label: '1 · 图片看图' },
            { value: '2', label: '2 · 视频流' },
          ] as Array<{ value: string; label: string; disabled?: boolean }>
        ).map(opt => (
          <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.label}
          </M3eOption>
        ))}
      </M3eDropdown>
      <M3eDropdown floatLabel="always"
        label="列表卡片样式 (articleStyle)"
        value={getIntStr('articleStyle', 0)}
        aria-label="列表卡片样式 (articleStyle)"
        className="m3-select-inner"
        style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
        onChange={e => {
          const value = (e.currentTarget as M3eDropdownElement).value
          const nextValue = typeof value === 'string' ? value : ''
          if (nextValue !== getIntStr('articleStyle', 0)) {
            setField('articleStyle', Number(nextValue))
          }
        }}
      >
        {(
          [
            { value: '0', label: '0 · 默认紧凑图左' },
            { value: '1', label: '1 · 大图卡片' },
            { value: '2', label: '2 · 双列瀑布' },
            { value: '3', label: '3 · 纯文字列表' },
            { value: '4', label: '4 · 右侧缩略图' },
          ] as Array<{ value: string; label: string; disabled?: boolean }>
        ).map(opt => (
          <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.label}
          </M3eOption>
        ))}
      </M3eDropdown>
      <M3eTextField
        type="text"
        value={getStr('concurrentRate')}
        label="并发限制 (concurrentRate)"
        placeholder="例如 1000 或 1/2000"
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('concurrentRate', v)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
      ></M3eTextField>
      <M3eTextField
        type="text"
        value={getIntStr('customOrder', 0)}
        label="排序序号 (customOrder)"
        onInput={event => {
          const v = (event.currentTarget as M3eTextFieldElement).value
          setField('customOrder', Number(v) || 0)
        }}
        className="m3-text-field"
        style={{ width: '100%' } as CSSProperties}
        {...({ inputmode: 'decimal' } as Record<string, string | undefined>)}
      ></M3eTextField>
    </div>

    <div className="m3-row-wrap" style={{ gap: 18, paddingTop: 4 }}>
      <label className="m3-row">
        <M3eSwitch
          checked={getBool('enabled', true)}
          onBeforeInput={e => e.preventDefault()}
          aria-label="启用订阅源"
          onClick={e => {
            if (e.defaultPrevented) return
            setField('enabled', !getBool('enabled', true))
          }}
        />
        <span className="m3-body-sm">启用订阅源</span>
      </label>
      <label className="m3-row">
        <M3eSwitch
          checked={getBool('singleUrl', false)}
          onBeforeInput={e => e.preventDefault()}
          aria-label="单 URL 入口 (singleUrl)"
          onClick={e => {
            if (e.defaultPrevented) return
            setField('singleUrl', !getBool('singleUrl', false))
          }}
        />
        <span className="m3-body-sm">单 URL 入口 (singleUrl)</span>
      </label>
      <label className="m3-row">
        <M3eSwitch
          checked={getBool('enabledCookieJar', true)}
          onBeforeInput={e => e.preventDefault()}
          aria-label="自动 CookieJar"
          onClick={e => {
            if (e.defaultPrevented) return
            setField('enabledCookieJar', !getBool('enabledCookieJar', true))
          }}
        />
        <span className="m3-body-sm">自动 CookieJar</span>
      </label>
    </div>

    <M3eTextarea
      rows={2}
      autosize={true}
      minRows={2}
      value={getStr('sourceComment')}
      label="注释说明 (sourceComment)"
      onInput={e => {
        const value = (e.currentTarget as M3eTextareaElement).value
        setField('sourceComment', value)
      }}
      className="m3-text-field m3-text-field-multiline"
      style={{ width: '100%' } as CSSProperties}
    ></M3eTextarea>
  </div>
)}
          </div>
          <div slot="actions" className="lgw-dialog-actions">
            <div className="lgw-action-row">
            <div className="m3-row m3-wrap m3-gap-1-5">
              <M3eButton
                variant="outlined"
                size="extra-small"
                type="button"
                loading={validating}
                data-tone="neutral"
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || validating) return
                  void handleValidate()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<M3eIcon variant="rounded" name="check" />}
                </span>
                校验
              </M3eButton>
              {!creating && detail && (
                <>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setDebugOpen(true)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<M3eIcon variant="rounded" name="bug_report" />}
                    </span>
                    调试
                  </M3eButton>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setLoginOpen(true)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<M3eIcon variant="rounded" name="key" />}
                    </span>
                    登录
                  </M3eButton>
                  <M3eIconButton
                    variant="standard"
                    size="extra-small"
                    aria-label="更多操作"
                    className="m3-icon-btn m3-icon-btn-sm"
                    onKeyDown={openMenuOnArrowDown}
                  >
                    <M3eIcon variant="rounded" name="more_horiz" />
                    <M3eMenuTrigger htmlFor={menuId} />
                  </M3eIconButton>
                  <M3eMenu id={menuId} positionX="before" positionY="below">
                    {(
                      [
                        {
                          key: 'var',
                          label: '源变量 (variable)',
                          icon: <M3eIcon variant="rounded" name="data_object" />,
                          onClick: () => void openVariableDialog(),
                        },
                        {
                          key: 'top',
                          label: '置顶排序',
                          icon: <M3eIcon variant="rounded" name="arrow_upward" />,
                          onClick: () => void handleMoveOrder('top'),
                        },
                        {
                          key: 'bottom',
                          label: '置底排序',
                          icon: <M3eIcon variant="rounded" name="arrow_downward" />,
                          onClick: () => void handleMoveOrder('bottom'),
                        },
                        {
                          key: 'delete',
                          label: '删除订阅源',
                          icon: <M3eIcon variant="rounded" name="delete" />,
                          danger: true,
                          dividerBefore: true,
                          onClick: () => void handleDelete(),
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
                </>
              )}
              <M3eButton
                variant="filled"
                size="extra-small"
                type="button"
                loading={saving}
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || saving) return
                  void handleSave()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<M3eIcon variant="rounded" name="save" />}
                </span>
                保存
              </M3eButton>
            </div>
            </div>
            <div className="lgw-dialog-actions-end">
              <M3eButton variant="text" type="button" disabled={saving} onClick={() => void requestDialogClose()}>
                取消
              </M3eButton>
              <M3eButton
                variant="filled"
                type="button"
                loading={saving}
                onClick={() => {
                  void (async () => {
                    const saved = await handleSave()
                    if (saved) {
                      pendingCloseResultRef.current = { saved }
                      closeEditorDialogNow()
                    }
                  })()
                }}
              >
                保存
              </M3eButton>
            </div>
          </div>
        </M3eDialog>
      {loginOpen && detail && (
        <SourceLoginModal
          mode="rss"
          sourceId={detail.id}
          sourceName={detail.sourceName}
          onClose={() => setLoginOpen(false)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {debugOpen && detail && (
        <RssDebugModal
          sourceId={detail.id}
          sourceName={detail.sourceName}
          onClose={() => setDebugOpen(false)}
        />
      )}

      {varOpen && detail && (
        <M3eDialog open className="m3-dialog m3-dialog-md  " onClosed={() => setVarOpen(false)}>
          <div slot="header" className="m3-dialog-header-slot">{`订阅源变量 · ${detail.sourceName}`}</div>
          <div className="m3-dialog-body">
            <div className="m3-stack m3-gap-2-5">
              {varComment && (
                <M3eCallout variant="primary" role="status">
                  {varComment}
                </M3eCallout>
              )}
              <M3eTextarea
                rows={5}
                autosize={true}
                minRows={5}
                value={varText}
                label="sourceVariable 内容"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setVarText(value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
            </div>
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
                    setVarOpen(false)
                  }}
                >
                  取消
                </M3eButton>
                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  loading={varBusy}
                  className="m3-btn"
                  onClick={e => {
                    if (e.defaultPrevented || varBusy) return
                    void saveVariable()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  保存变量
                </M3eButton>
              </>
            }
          </div>
        </M3eDialog>
      )}
      </>
    )
  }

  return (
    <>
      <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-source-editor-card">
      <div slot="content" className="m3-card-body">
        <div className="m3-stack m3-gap-3-5">
          <div className="m3-source-editor-header">
            <div className="m3-row m3-flex-1">
              {onBack && (
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  aria-label="返回列表"
                  className="m3-icon-btn m3-icon-btn-sm m3-mobile-only"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    onBack?.()
                  }}
                >
                  <M3eIcon variant="rounded" name="arrow_back" />
                </M3eIconButton>
              )}
              {onToggleList && (
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  title={listCollapsed ? '展开订阅源列表' : '收起订阅源列表'}
                  aria-label={listCollapsed ? '展开订阅源列表' : '收起订阅源列表'}
                  className="m3-icon-btn m3-icon-btn-sm m3-desktop-only"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    onToggleList?.()
                  }}
                >
                  <M3eIcon variant="rounded" name="view_sidebar" />
                </M3eIconButton>
              )}
              <div className="m3-stack m3-flex-1 m3-gap-0-5">
                <div className="m3-row m3-wrap m3-gap-1-5">
                  <span className="m3-title-md m3-truncate">{title}</span>
                  {dirty && (
                    <M3eBadge className="m3-tag m3-tag-tonal m3-tag-warning">未保存</M3eBadge>
                  )}
                  {detail && (
                    <M3eBadge
                      className={[
                        'm3-tag',
                        'm3-tag-' + 'tonal',
                        'm3-tag-' + (detail.enabled ? 'success': 'neutral'),
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >{detail.enabled ? '已启用' : '已禁用'}</M3eBadge>
                  )}
                  {detail?.singleUrl && (
                    <M3eBadge className="m3-tag m3-tag-tonal m3-tag-primary">单源模式</M3eBadge>
                  )}
                </div>
                {detail && (
                  <span className="m3-body-xs m3-muted m3-mono m3-truncate">{detail.sourceUrl}</span>
                )}
              </div>
            </div>

            <div className="m3-row m3-wrap m3-gap-1-5">
              <M3eButton
                variant="outlined"
                size="extra-small"
                type="button"
                loading={validating}
                data-tone="neutral"
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || validating) return
                  void handleValidate()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<M3eIcon variant="rounded" name="check" />}
                </span>
                校验
              </M3eButton>
              {!creating && detail && (
                <>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setDebugOpen(true)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<M3eIcon variant="rounded" name="bug_report" />}
                    </span>
                    调试
                  </M3eButton>
                  <M3eButton
                    variant="outlined"
                    size="extra-small"
                    type="button"
                    data-tone="neutral"
                    className="m3-btn m3-btn-xs"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setLoginOpen(true)
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<M3eIcon variant="rounded" name="key" />}
                    </span>
                    登录
                  </M3eButton>
                  <M3eIconButton
                    variant="standard"
                    size="extra-small"
                    aria-label="更多操作"
                    className="m3-icon-btn m3-icon-btn-sm"
                    onKeyDown={openMenuOnArrowDown}
                  >
                    <M3eIcon variant="rounded" name="more_horiz" />
                    <M3eMenuTrigger htmlFor={menuId} />
                  </M3eIconButton>
                  <M3eMenu id={menuId} positionX="before" positionY="below">
                    {(
                      [
                        {
                          key: 'var',
                          label: '源变量 (variable)',
                          icon: <M3eIcon variant="rounded" name="data_object" />,
                          onClick: () => void openVariableDialog(),
                        },
                        {
                          key: 'top',
                          label: '置顶排序',
                          icon: <M3eIcon variant="rounded" name="arrow_upward" />,
                          onClick: () => void handleMoveOrder('top'),
                        },
                        {
                          key: 'bottom',
                          label: '置底排序',
                          icon: <M3eIcon variant="rounded" name="arrow_downward" />,
                          onClick: () => void handleMoveOrder('bottom'),
                        },
                        {
                          key: 'delete',
                          label: '删除订阅源',
                          icon: <M3eIcon variant="rounded" name="delete" />,
                          danger: true,
                          dividerBefore: true,
                          onClick: () => void handleDelete(),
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
                </>
              )}
              <M3eButton
                variant="filled"
                size="extra-small"
                type="button"
                loading={saving}
                className="m3-btn m3-btn-xs"
                onClick={e => {
                  if (e.defaultPrevented || saving) return
                  void handleSave()
                }}
              >
                <M3eLoadingIndicator slot="loading-indicator" />
                <span slot="icon" className="m3-slot-icon">
                  {<M3eIcon variant="rounded" name="save" />}
                </span>
                保存
              </M3eButton>
            </div>
          </div>

          {validationMsg && (
            <M3eCallout variant={validationMsg.ok ? 'secondary' : 'error'} role={validationMsg.ok ? 'status' : 'alert'}>
              {validationMsg.text}
            </M3eCallout>
          )}

          <div className="m3-tabs-wrap">
            <M3eTabs className="m3-tabs" variant="primary" stretch={false}>
              {(
                [
                  { value: 'basic', label: '基本设置' },
                  { value: 'list', label: '分类与列表规则' },
                  { value: 'content', label: '正文、样式与登录' },
                  { value: 'json', label: 'JSON 原文' },
                ] as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
              ).map(tabItem => (
                <M3eTab
                  key={tabItem.value}
                  selected={tabItem.value === tab}
                  onClick={() => {
                    if (tabItem.value !== tab) {
                      setTab((tabItem.value as EditorTab) || 'basic')
                    }
                  }}
                >
                  {tabItem.icon ? (
                    <span slot="icon" className="m3-tab-icon">
                      {tabItem.icon}
                    </span>
                  ) : null}
                  {tabItem.label}
                  {typeof tabItem.badge === 'number' && tabItem.badge > 0 ? (
                    <M3eBadge className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</M3eBadge>
                  ) : null}
                </M3eTab>
              ))}
            </M3eTabs>
          </div>

          {!parsedObj && tab !== 'json' && (
            <M3eCallout variant="tertiary" role="status">
              <span slot="icon">{<M3eIcon variant="rounded" name="warning" />}</span>
              当前 JSON 原文无法解析，请切换到“JSON 原文”修复语法后再切回表单模式。
            </M3eCallout>
          )}

          {tab === 'basic' && parsedObj && (
            <div className="m3-stack">
              <div className="m3-source-field-grid">
                <M3eTextField
                  type="text"
                  value={getStr('sourceName')}
                  label="订阅源名称 (sourceName)"
                  required
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('sourceName', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('sourceUrl')}
                  label="订阅源地址 / 唯一键 (sourceUrl)"
                  required
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('sourceUrl', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('sourceGroup', 'group')}
                  label="分组 (sourceGroup)"
                  placeholder="多个分组可用逗号分隔"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('sourceGroup', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('sourceIcon')}
                  label="图标地址 (sourceIcon)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('sourceIcon', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eDropdown floatLabel="always"
                  label="订阅类型 (type)"
                  value={getIntStr('type', 0)}
                  aria-label="订阅类型 (type)"
                  className="m3-select-inner"
                  style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
                  onChange={e => {
                    const value = (e.currentTarget as M3eDropdownElement).value
                    const nextValue = typeof value === 'string' ? value : ''
                    if (nextValue !== getIntStr('type', 0)) {
                      setField('type', Number(nextValue))
                    }
                  }}
                >
                  {(
                    [
                      { value: '0', label: '0 · 文章列表' },
                      { value: '1', label: '1 · 图片看图' },
                      { value: '2', label: '2 · 视频流' },
                    ] as Array<{ value: string; label: string; disabled?: boolean }>
                  ).map(opt => (
                    <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </M3eOption>
                  ))}
                </M3eDropdown>
                <M3eDropdown floatLabel="always"
                  label="列表卡片样式 (articleStyle)"
                  value={getIntStr('articleStyle', 0)}
                  aria-label="列表卡片样式 (articleStyle)"
                  className="m3-select-inner"
                  style={{ width: '100%', '--md-sys-density-scale': '0' } as CSSProperties}
                  onChange={e => {
                    const value = (e.currentTarget as M3eDropdownElement).value
                    const nextValue = typeof value === 'string' ? value : ''
                    if (nextValue !== getIntStr('articleStyle', 0)) {
                      setField('articleStyle', Number(nextValue))
                    }
                  }}
                >
                  {(
                    [
                      { value: '0', label: '0 · 默认紧凑图左' },
                      { value: '1', label: '1 · 大图卡片' },
                      { value: '2', label: '2 · 双列瀑布' },
                      { value: '3', label: '3 · 纯文字列表' },
                      { value: '4', label: '4 · 右侧缩略图' },
                    ] as Array<{ value: string; label: string; disabled?: boolean }>
                  ).map(opt => (
                    <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </M3eOption>
                  ))}
                </M3eDropdown>
                <M3eTextField
                  type="text"
                  value={getStr('concurrentRate')}
                  label="并发限制 (concurrentRate)"
                  placeholder="例如 1000 或 1/2000"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('concurrentRate', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getIntStr('customOrder', 0)}
                  label="排序序号 (customOrder)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('customOrder', Number(v) || 0)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                  {...({ inputmode: 'decimal' } as Record<string, string | undefined>)}
                ></M3eTextField>
              </div>

              <div className="m3-row-wrap" style={{ gap: 18, paddingTop: 4 }}>
                <label className="m3-row">
                  <M3eSwitch
                    checked={getBool('enabled', true)}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="启用订阅源"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setField('enabled', !getBool('enabled', true))
                    }}
                  />
                  <span className="m3-body-sm">启用订阅源</span>
                </label>
                <label className="m3-row">
                  <M3eSwitch
                    checked={getBool('singleUrl', false)}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="单 URL 入口 (singleUrl)"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setField('singleUrl', !getBool('singleUrl', false))
                    }}
                  />
                  <span className="m3-body-sm">单 URL 入口 (singleUrl)</span>
                </label>
                <label className="m3-row">
                  <M3eSwitch
                    checked={getBool('enabledCookieJar', true)}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="自动 CookieJar"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setField('enabledCookieJar', !getBool('enabledCookieJar', true))
                    }}
                  />
                  <span className="m3-body-sm">自动 CookieJar</span>
                </label>
              </div>

              <M3eTextarea
                rows={2}
                autosize={true}
                minRows={2}
                value={getStr('sourceComment')}
                label="注释说明 (sourceComment)"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('sourceComment', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
            </div>
          )}

          {tab === 'list' && parsedObj && (
            <div className="m3-stack">
              <M3eTextarea
                rows={3}
                autosize={true}
                minRows={3}
                value={getStr('sortUrl')}
                label="分类地址 / 动态 JS (sortUrl)"
                placeholder={'每行一个 名称::URL 或支持 @js: / <js>...'}
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('sortUrl', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
              <div className="m3-source-field-grid">
                <M3eTextField
                  type="text"
                  value={getStr('ruleArticles')}
                  label="文章列表规则 (ruleArticles)"
                  placeholder="留空走内置 RSS/Atom XML 解析"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleArticles', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleNextPage')}
                  label="下一页规则 (ruleNextPage)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleNextPage', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleTitle')}
                  label="标题规则 (ruleTitle)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleTitle', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('rulePubDate')}
                  label="发布日期规则 (rulePubDate)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('rulePubDate', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleDescription')}
                  label="摘要规则 (ruleDescription)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleDescription', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleImage')}
                  label="封面图规则 (ruleImage)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleImage', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleLink')}
                  label="文章链接规则 (ruleLink)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleLink', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('coverDecodeJs')}
                  label="图片解密 JS (coverDecodeJs)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('coverDecodeJs', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('searchUrl')}
                  label="搜索地址 (searchUrl)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('searchUrl', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('ruleSearch')}
                  label="搜索结果规则 (ruleSearch)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('ruleSearch', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
              </div>
            </div>
          )}

          {tab === 'content' && parsedObj && (
            <div className="m3-stack">
              <M3eTextarea
                rows={3}
                autosize={true}
                minRows={3}
                value={getStr('ruleContent')}
                label="正文规则 (ruleContent)"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('ruleContent', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
              <div className="m3-source-field-grid">
                <M3eTextarea
                  rows={2}
                  autosize={true}
                  minRows={2}
                  value={getStr('style')}
                  label="自定义样式 CSS (style)"
                  onInput={e => {
                    const value = (e.currentTarget as M3eTextareaElement).value
                    setField('style', value)
                  }}
                  className="m3-text-field m3-text-field-multiline"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextarea>
                <M3eTextarea
                  rows={2}
                  autosize={true}
                  minRows={2}
                  value={getStr('header')}
                  label="请求头 (header)"
                  onInput={e => {
                    const value = (e.currentTarget as M3eTextareaElement).value
                    setField('header', value)
                  }}
                  className="m3-text-field m3-text-field-multiline"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextarea>
                <M3eTextField
                  type="text"
                  value={getStr('contentWhitelist')}
                  label="正文白名单 (contentWhitelist)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('contentWhitelist', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('contentBlacklist')}
                  label="正文黑名单 (contentBlacklist)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('contentBlacklist', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('loginUrl')}
                  label="登录地址 (loginUrl)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('loginUrl', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
                <M3eTextField
                  type="text"
                  value={getStr('variableComment')}
                  label="变量说明 (variableComment)"
                  onInput={event => {
                    const v = (event.currentTarget as M3eTextFieldElement).value
                    setField('variableComment', v)
                  }}
                  className="m3-text-field"
                  style={{ width: '100%' } as CSSProperties}
                ></M3eTextField>
              </div>
              <M3eTextarea
                rows={3}
                autosize={true}
                minRows={3}
                value={getStr('loginUi')}
                label="登录 UI JSON (loginUi)"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('loginUi', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
              <M3eTextarea
                rows={2}
                autosize={true}
                minRows={2}
                value={getStr('loginCheckJs')}
                label="登录检测 JS (loginCheckJs)"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('loginCheckJs', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
              <M3eTextarea
                rows={2}
                autosize={true}
                minRows={2}
                value={getStr('jsLib')}
                label="公共 JS 库 (jsLib)"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setField('jsLib', value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
              <div className="m3-row-wrap" style={{ gap: 18 }}>
                <label className="m3-row">
                  <M3eSwitch
                    checked={getBool('enableJs', true)}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="页面启用 JS"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setField('enableJs', !getBool('enableJs', true))
                    }}
                  />
                  <span className="m3-body-sm">页面启用 JS (enableJs，WebUI 阅读器将按沙盒安全策略降级)</span>
                </label>
                <label className="m3-row">
                  <M3eSwitch
                    checked={getBool('loadWithBaseUrl', true)}
                    onBeforeInput={e => e.preventDefault()}
                    aria-label="loadWithBaseUrl"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      setField('loadWithBaseUrl', !getBool('loadWithBaseUrl', true))
                    }}
                  />
                  <span className="m3-body-sm">loadWithBaseUrl</span>
                </label>
              </div>
            </div>
          )}

          {tab === 'json' && (
            <div className="m3-stack m3-gap-2">
              <div className="m3-between">
                <span className="m3-body-xs m3-muted">
                  完整 Android RssSource JSON（保留所有自定义扩展字段）
                </span>
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  type="button"
                  data-tone="neutral"
                  className="m3-btn m3-btn-xs"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    handleFormatJson?.()
                  }}
                >
                  格式化 JSON
                </M3eButton>
              </div>
              <M3eTextarea
                label="订阅源 JSON 编辑器"
                className="m3-text-field m3-mono"
                value={jsonText}
                rows={16}
                onInput={event => updateJson((event.currentTarget as M3eTextareaElement).value)}
                spellCheck={false}
              />
            </div>
          )}
        </div>

      </div>
      </M3eCard>
      {loginOpen && detail && (
        <SourceLoginModal
          mode="rss"
          sourceId={detail.id}
          sourceName={detail.sourceName}
          onClose={() => setLoginOpen(false)}
          onToast={(msg, type) => {
            if (type === 'error') toast.error(msg)
            else if (type === 'success') toast.success(msg)
            else toast.info(msg)
          }}
        />
      )}

      {debugOpen && detail && (
        <RssDebugModal
          sourceId={detail.id}
          sourceName={detail.sourceName}
          onClose={() => setDebugOpen(false)}
        />
      )}

      {varOpen && detail && (
        <M3eDialog open className="m3-dialog m3-dialog-md  " onClosed={() => setVarOpen(false)}>
          <div slot="header" className="m3-dialog-header-slot">{`订阅源变量 · ${detail.sourceName}`}</div>
          <div className="m3-dialog-body">
            <div className="m3-stack m3-gap-2-5">
              {varComment && (
                <M3eCallout variant="primary" role="status">
                  {varComment}
                </M3eCallout>
              )}
              <M3eTextarea
                rows={5}
                autosize={true}
                minRows={5}
                value={varText}
                label="sourceVariable 内容"
                onInput={e => {
                  const value = (e.currentTarget as M3eTextareaElement).value
                  setVarText(value)
                }}
                className="m3-text-field m3-text-field-multiline"
                style={{ width: '100%' } as CSSProperties}
              ></M3eTextarea>
            </div>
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
                    setVarOpen(false)
                  }}
                >
                  取消
                </M3eButton>
                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  loading={varBusy}
                  className="m3-btn"
                  onClick={e => {
                    if (e.defaultPrevented || varBusy) return
                    void saveVariable()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  保存变量
                </M3eButton>
              </>
            }
          </div>
        </M3eDialog>
      )}
    </>
  )
}
