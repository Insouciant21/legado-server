import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import type { ReactNode, CSSProperties } from 'react'
import { M3eButton } from '@m3e/react/button'
import { M3eCard } from '@m3e/react/card'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eDropdown, type M3eDropdownElement } from '@m3e/react/dropdown'
import { M3eIconButton } from '@m3e/react/icon-button'
import { M3eLoadingIndicator } from '@m3e/react/loading-indicator'
import { M3eMenu, M3eMenuGap, M3eMenuItem } from '@m3e/react/menu'
import { M3eOption } from '@m3e/react/option'
import { M3eButtonSegment, M3eSegmentedButton } from '@m3e/react/segmented-button'
import { M3eSwitch } from '@m3e/react/switch'
import { M3eTab, M3eTabs } from '@m3e/react/tabs'
import { M3eTextField, type M3eTextFieldElement } from '@m3e/react/text-field'
import { useTranslation } from 'react-i18next'
import { api, SourceRecord, SourceSummary } from '../../api'
import { confirmDialog, isConfirmDialogOpen } from '../../ConfirmDialog'
import { Icon } from '../../icons'
import { toast } from '../../Toast'

import { SourceDebugModal } from './SourceDebugModal'
import { SourceVariableModal } from './SourceVariableModal'
import {
  countTabFilled,
  createNewSourceTemplate,
  formatSourceJson,
  hasLoginConfig,
  parseSourceObject,
  patchFieldValue,
  patchTopLevelValue,
  prettyPrintRawJson,
  readBoolFlag,
  readFieldValue,
  readSourceType,
  SOURCE_TABS,
  SOURCE_TYPE_OPTIONS,
  SourceFieldSpec,
  SourceJsonObject,
  SourceTabId,
} from './sourceSchema'

type EditorMode = 'form' | 'json'

function CodeModal({
  field,
  value,
  readonly,
  onChange,
  onClose,
}: {
  field: SourceFieldSpec | null
  value: string
  readonly?: boolean
  onChange: (next: string) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(value)
  const [wrap, setWrap] = useState(true)

  useEffect(() => {
    setDraft(value)
  }, [value, field?.key, field?.section])

  if (!field) return null

  return (
    <M3eDialog
      open={Boolean(field)}
      className="m3-dialog m3-dialog-xl  "
      onClosed={() => {
        if (Boolean(field)) onClose()
      }}
    >
      <div
        slot="header"
        className="m3-dialog-header-slot"
      >{`${field.label}${field.section ? ` (${field.section}.${field.key})` : ` (${field.key})`}`}</div>
      <div className="m3-dialog-body">
        <textarea
          className="m3-code-area m3-code-area-lg"
          value={draft}
          readOnly={readonly}
          spellCheck={false}
          style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre' }}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Tab' && !readonly) {
              e.preventDefault()
              const el = e.currentTarget
              const start = el.selectionStart
              const end = el.selectionEnd
              const next = draft.slice(0, start) + '  ' + draft.slice(end)
              setDraft(next)
              window.requestAnimationFrame(() => {
                el.selectionStart = el.selectionEnd = start + 2
              })
            }
          }}
        />
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        {
          <>
            <M3eButton
              variant="text"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                setWrap(v => !v)
              }}
            >
              {wrap ? '关闭换行' : '自动换行'}
            </M3eButton>
            <span className="m3-body-xs m3-muted m3-mono">{draft.length} 字符</span>
            <div style={{ flex: 1 }} />
            <M3eButton
              variant="text"
              size="small"
              type="button"
              data-tone="neutral"
              className="m3-btn m3-btn-sm"
              onClick={e => {
                if (e.defaultPrevented) return
                onClose?.()
              }}
            >
              取消
            </M3eButton>
            {!readonly && (
              <M3eButton
                variant="filled"
                size="small"
                type="button"
                className="m3-btn m3-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  onChange(draft)
                  onClose()
                }}
              >
                应用
              </M3eButton>
            )}
          </>
        }
      </div>
    </M3eDialog>
  )
}

export function SourceEditor({
  selected,
  isCreating,
  listCollapsed,
  onToggleListCollapsed,
  onSaved,
  onCreated,
  onDeleted,
  onOpenLogin,
  onBack,
  onDirtyChange,
}: {
  selected: SourceSummary | null
  isCreating: boolean
  listCollapsed: boolean
  onToggleListCollapsed: () => void
  onSaved: () => void
  onCreated: (created: SourceRecord) => void
  onDeleted: () => void
  onOpenLogin?: (source: SourceSummary) => void
  onBack?: () => void
  onDirtyChange?: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const [record, setRecord] = useState<SourceRecord | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [rawText, setRawText] = useState('')
  const [savedText, setSavedText] = useState('')
  const [mode, setMode] = useState<EditorMode>('form')
  const [activeTab, setActiveTab] = useState<SourceTabId>('base')
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({})
  const [jsonWrap, setJsonWrap] = useState(true)
  const [status, setStatus] = useState<{ message: string; isError: boolean } | null>(null)
  const [expandedField, setExpandedField] = useState<SourceFieldSpec | null>(null)
  const [showDebugModal, setShowDebugModal] = useState(false)
  const [showVariableModal, setShowVariableModal] = useState(false)

  const isDirty = rawText !== savedText
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty

  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    if (isCreating) {
      const initial = formatSourceJson(createNewSourceTemplate())
      setRecord(null)
      setRawText(initial)
      setSavedText(initial)
      setStatus(null)
      setActiveTab('base')
      setMode('form')
      setLoading(false)
      return
    }
    if (!selected) {
      setRecord(null)
      setRawText('')
      setSavedText('')
      setStatus(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setStatus(null)
    void api.source(selected.id).then(value => {
      if (cancelled) return
      const pretty = prettyPrintRawJson(value.json) ?? value.json
      setRecord(value)
      setRawText(pretty)
      setSavedText(pretty)
      setStatus(null)
    }).catch(error => {
      if (cancelled) return
      setStatus({ message: error instanceof Error ? error.message : '加载书源失败', isError: true })
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [selected?.id, selected?.version, selected?.enabled, isCreating])

  const parsed = useMemo(() => parseSourceObject(rawText), [rawText])
  const sourceObj = parsed.obj

  const currentName = useMemo(() => {
    const fromObj = sourceObj && typeof sourceObj.bookSourceName === 'string' ? sourceObj.bookSourceName.trim() : ''
    return fromObj || selected?.name || (isCreating ? '新建书源' : '')
  }, [sourceObj, selected?.name, isCreating])

  const currentUrl = useMemo(() => {
    const fromObj = sourceObj && typeof sourceObj.bookSourceUrl === 'string' ? sourceObj.bookSourceUrl.trim() : ''
    return fromObj || selected?.url || ''
  }, [sourceObj, selected?.url])

  const updateObject = useCallback((nextObj: SourceJsonObject) => {
    setRawText(formatSourceJson(nextObj))
    setStatus(null)
  }, [])

  const save = useCallback(async (): Promise<SourceRecord | null> => {
    if (saving) return null
    const check = parseSourceObject(rawText)
    if (!check.obj) {
      setStatus({ message: check.error || 'JSON 格式错误', isError: true })
      toast.error(check.error || 'JSON 格式错误')
      return null
    }
    const urlVal = typeof check.obj.bookSourceUrl === 'string' ? check.obj.bookSourceUrl.trim() : ''
    if (!urlVal) {
      setStatus({ message: '请填写源地址 (bookSourceUrl)', isError: true })
      toast.error('请填写源地址 (bookSourceUrl)')
      setActiveTab('base')
      return null
    }

    setSaving(true)
    try {
      if (isCreating) {
        const created = await api.createSource(rawText)
        const pretty = prettyPrintRawJson(created.json) ?? created.json
        setRecord(created)
        setRawText(pretty)
        setSavedText(pretty)
        setStatus({ message: '已创建书源', isError: false })
        toast.success('已创建书源')
        onCreated(created)
        return created
      }
      if (!record || !selected || record.id !== selected.id) return null
      const next = await api.save(selected.id, rawText, record.version)
      const pretty = prettyPrintRawJson(next.json) ?? next.json
      setRecord(next)
      setRawText(pretty)
      setSavedText(pretty)
      setStatus({ message: t('source.saved', '已保存'), isError: false })
      toast.success(t('source.saved', '已保存'))
      onSaved()
      return next
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('source.saveFailed', '保存失败')
      setStatus({ message: msg, isError: true })
      toast.error(msg)
      return null
    } finally {
      setSaving(false)
    }
  }, [isCreating, onCreated, onSaved, rawText, record, saving, selected, t])

  // Ctrl+S / Cmd+S 保存快捷键（模态弹窗或确认框打开时暂停，防止穿透触发保存）
  useEffect(() => {
    if (!selected && !isCreating) return
    const hasOpenModalDialog = () => {
      if (isConfirmDialogOpen()) return true
      for (const dlg of document.querySelectorAll('m3e-dialog')) {
        if (dlg.shadowRoot?.querySelector('dialog[open]')) return true
      }
      return false
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (hasOpenModalDialog()) return
        e.preventDefault()
        void save()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selected, isCreating, save])

  // 对齐 Android：调试 / 登录 / 设置源变量前若有改动先自动保存
  const ensureSavedThen = async (action: (id: string) => void) => {
    if (isCreating || isDirtyRef.current) {
      const saved = await save()
      if (!saved) return
      action(saved.id)
      return
    }
    if (selected) action(selected.id)
  }

  const handleModeChange = (nextMode: EditorMode) => {
    if (nextMode === mode) return
    if (nextMode === 'form' && !parsed.obj) {
      toast.error(`JSON 语法错误，无法切换到表单：${parsed.error}`)
      setStatus({ message: `JSON 语法错误：${parsed.error}`, isError: true })
      return
    }
    if (nextMode === 'json' && parsed.obj) {
      setRawText(formatSourceJson(parsed.obj))
    }
    setMode(nextMode)
  }

  const handleValidate = async () => {
    await ensureSavedThen(id => {
      void api.validate(id).then(result => {
        const msg = result.valid
          ? (result.warnings.join('；') || t('source.validatePass', '结构校验通过'))
          : result.errors.join('；')
        setStatus({ message: msg, isError: !result.valid })
        if (result.valid) toast.success(msg)
        else toast.error(msg)
      }).catch(error => {
        const msg = error instanceof Error ? error.message : t('source.validateFailed', '校验失败')
        setStatus({ message: msg, isError: true })
      })
    })
  }

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(rawText)
      toast.success('已复制书源 JSON')
    } catch {
      toast.error('复制失败')
    }
  }

  const handlePasteJson = async () => {
    try {
      const clip = await navigator.clipboard.readText()
      const check = parseSourceObject(clip)
      if (!check.obj) {
        toast.error(`剪贴板不是有效书源 JSON：${check.error}`)
        return
      }
      const confirmed = await confirmDialog({
        title: '覆盖当前编辑内容',
        message: '确认用剪贴板中的书源 JSON 覆盖当前编辑内容？',
        confirmLabel: '覆盖',
        tone: 'danger',
      })
      if (!confirmed) return
      const nextObj = { ...check.obj }
      if (!isCreating && selected) {
        nextObj.bookSourceUrl = selected.id
      }
      setRawText(formatSourceJson(nextObj))
      setStatus({ message: '已粘贴覆盖，请检查后保存', isError: false })
    } catch {
      toast.error('无法读取剪贴板')
    }
  }

  const handleClearCookie = async () => {
    if (!selected) return
    try {
      await Promise.all([
        api.clearSourceLoginHeader(selected.id),
        api.clearSourceLoginInfo(selected.id),
      ])
      toast.success('已清空登录信息与 Cookie')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '清空失败')
    }
  }

  const handleDelete = async () => {
    if (!selected) return
    const confirmed = await confirmDialog({
      title: '删除书源',
      message: `确定删除“${selected.name}”？`,
      confirmLabel: '删除',
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await api.remove(selected.id)
      toast.success(`已删除“${selected.name}”`)
      onDeleted()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败')
    }
  }

  if (!selected && !isCreating) {
    return (
      <M3eCard variant="filled" className="m3-card m3-empty-card m3-sources-empty">
        <div className="m3-card-body m3-empty-card-body">
          <div className="m3-empty">
            <div className="m3-empty-icon">{<Icon name="book" size={24} />}</div>
            <div className="m3-empty-title">{t('source.selectOneSource', '选择书源以编辑')}</div>
          </div>
        </div>
      </M3eCard>
    )
  }

  const currentTabSpec = SOURCE_TABS.find(tab => tab.id === activeTab) ?? SOURCE_TABS[0]
  const primaryFields = currentTabSpec.fields.filter(f => !f.advanced)
  const advancedFields = currentTabSpec.fields.filter(f => f.advanced)
  const advancedFilledCount = advancedFields.filter(f => readFieldValue(sourceObj, f).trim() !== '').length
  const isAdvancedOpen = Boolean(advancedOpen[currentTabSpec.id])

  const enabledFlag = readBoolFlag(sourceObj, 'enabled', true)
  const exploreFlag = readBoolFlag(sourceObj, 'enabledExplore', false)
  const cookieJarFlag = readBoolFlag(sourceObj, 'enabledCookieJar', true)
  const sourceTypeVal = readSourceType(sourceObj)
  const loginCapable = Boolean(selected?.hasLogin || hasLoginConfig(sourceObj))

  const checkKeyWordVal = sourceObj
    ? readFieldValue(sourceObj, { section: 'ruleSearch', key: 'checkKeyWord', label: '' })
    : ''
  const hasExploreRule = Boolean(
    sourceObj && typeof sourceObj.exploreUrl === 'string' && sourceObj.exploreUrl.trim() !== '',
  )
  const variableCommentVal = sourceObj && typeof sourceObj.variableComment === 'string'
    ? sourceObj.variableComment
    : ''

  const renderField = (field: SourceFieldSpec) => {
    const val = readFieldValue(sourceObj, field)
    const isReadonly = Boolean(field.readonlyOnEdit && !isCreating)
    const isCodeOrMulti = field.kind === 'code' || field.kind === 'multiline'
    const fieldKey = `${field.section ?? 'root'}.${field.key}`

    return (
      <div key={fieldKey} className={`m3-source-field${field.fullWidth ? ' m3-source-field-full' : ''}`}>
        {isCodeOrMulti ? (
          <div className="m3-stack m3-gap-1">
            <div className="m3-between m3-gap-1-5">
              <label className="m3-label-sm m3-muted">
                {field.label}
                <span className="m3-mono" style={{ marginLeft: 6, opacity: 0.7 }}>
                  {field.key}
                </span>
              </label>
              <M3eIconButton
                variant="standard"
                size="extra-small"
                title="全屏编辑"
                aria-label="全屏编辑"
                className="m3-icon-btn m3-icon-btn-sm"
                onClick={e => {
                  if (e.defaultPrevented) return
                  setExpandedField(field)
                }}
              >
                <Icon name="maximize" size={14} />
              </M3eIconButton>
            </div>
            <textarea
              className={`m3-code-area${field.kind === 'code' ? '' : ' m3-code-area-text'}`}
              rows={field.rows ?? 3}
              value={val}
              readOnly={isReadonly}
              placeholder={field.placeholder}
              spellCheck={false}
              onChange={e => {
                if (!sourceObj) return
                updateObject(patchFieldValue(sourceObj, field, e.target.value))
              }}
            />
          </div>
        ) : (
          <M3eTextField
            type={
              (field.kind === 'number' ? 'number' : 'text') === 'number'
                ? 'text'
                : ((field.kind === 'number' ? 'number' : 'text') as
                    'text' | 'password' | 'email' | 'search' | 'tel' | 'url')
            }
            value={val}
            label={`${field.label} (${field.key})`}
            placeholder={field.placeholder}
            required={field.required}
            readonly={isReadonly}
            onInput={event => {
              const next = (event.currentTarget as M3eTextFieldElement).value
              if (!sourceObj || isReadonly) return
              updateObject(patchFieldValue(sourceObj, field, next))
            }}
            className="m3-text-field"
            style={{ width: '100%' } as CSSProperties}
            {...({
              spellcheck: String(false),
              inputmode: (field.kind === 'number' ? 'number' : 'text') === 'number' ? 'decimal' : undefined,
            } as Record<string, string | undefined>)}
          >
            <span slot="suffix" className="m3-field-suffix-slot">
              {isReadonly && val ? (
                <M3eIconButton
                  variant="standard"
                  size="extra-small"
                  title="复制地址"
                  aria-label="复制地址"
                  className="m3-icon-btn m3-icon-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented) return
                    e.stopPropagation()
                    void navigator.clipboard.writeText(val).then(() => toast.success('已复制源地址'))
                  }}
                >
                  <Icon name="copy" size={14} />
                </M3eIconButton>
              ) : undefined}
            </span>
          </M3eTextField>
        )}
      </div>
    )
  }

  return (
    <>
      <M3eCard variant="outlined" className="m3-card m3-card-outlined m3-source-editor-card">
        <div className="m3-card-body">
          <div className="m3-stack">
            {/* 顶部工具栏：标题与更多菜单同行，操作按钮独立成行，避免窄屏出现孤立的更多按钮 */}
            <div className="m3-source-editor-header">
              <div className="m3-source-header-top">
                {onBack && (
                  <div className="m3-mobile-only">
                    <M3eIconButton
                      variant="standard"
                      size="extra-small"
                      title="返回列表"
                      aria-label="返回列表"
                      className="m3-icon-btn m3-icon-btn-sm"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        onBack?.()
                      }}
                    >
                      <Icon name="arrowLeft" size={18} />
                    </M3eIconButton>
                  </div>
                )}
                <div className="m3-desktop-only">
                  <M3eIconButton
                    variant="standard"
                    size="extra-small"
                    toggle
                    selected={listCollapsed}
                    title={listCollapsed ? '展开书源列表' : '收起书源列表'}
                    aria-label={listCollapsed ? '展开书源列表' : '收起书源列表'}
                    className="m3-icon-btn m3-icon-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented) return
                      onToggleListCollapsed?.()
                    }}
                  >
                    <Icon name="panelLeft" size={18} />
                  </M3eIconButton>
                </div>
                <div className="m3-stack m3-flex-1 m3-gap-0-5">
                  <div className="m3-row-wrap m3-gap-1-5">
                    <span className="m3-title-md m3-truncate">{currentName || '未命名书源'}</span>
                    {isDirty && (
                      <span className="m3-tag m3-tag-tonal m3-tag-warning m3-tag-xs">
                        <span className="m3-tag-label">未保存</span>
                      </span>
                    )}
                    {!enabledFlag && (
                      <span className="m3-tag m3-tag-tonal m3-tag-neutral m3-tag-xs">
                        <span className="m3-tag-label">停用</span>
                      </span>
                    )}
                  </div>
                  {currentUrl && (
                    <span className="m3-body-xs m3-muted m3-mono m3-truncate">{currentUrl}</span>
                  )}
                </div>
                <div className="m3-source-header-more">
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
                          title="更多操作"
                          aria-label="更多操作"
                          className="m3-icon-btn m3-icon-btn-sm"
                        >
                          <Icon name="more" size={18} />
                        </M3eIconButton>
                      }
                    </span>
                    <M3eMenu positionX="before" positionY="below">
                      {(
                        [
                          {
                            key: 'variable',
                            label: '设置源变量',
                            icon: <Icon name="braces" size={15} />,
                            onClick: () => void ensureSavedThen(() => setShowVariableModal(true)),
                          },
                          {
                            key: 'validate',
                            label: '结构校验',
                            icon: <Icon name="checkCircle" size={15} />,
                            onClick: () => void handleValidate(),
                          },
                          {
                            key: 'copy',
                            label: '复制 JSON',
                            icon: <Icon name="copy" size={15} />,
                            onClick: () => void handleCopyJson(),
                          },
                          {
                            key: 'paste',
                            label: '粘贴覆盖',
                            icon: <Icon name="paste" size={15} />,
                            onClick: () => void handlePasteJson(),
                          },
                          ...(!isCreating && selected
                            ? [
                                {
                                  key: 'clear-cookie',
                                  label: '清空登录与 Cookie',
                                  icon: <Icon name="cookie" size={15} />,
                                  onClick: () => void handleClearCookie(),
                                },
                                {
                                  key: 'delete',
                                  label: '删除书源',
                                  icon: <Icon name="trash" size={15} />,
                                  danger: true,
                                  onClick: () => void handleDelete(),
                                },
                              ]
                            : []),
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
                </div>
              </div>

              <div className="m3-source-header-actions">
                <M3eSegmentedButton className="m3-connected-group" aria-label="编辑模式">
                  {(
                    [
                      { value: 'form', label: '表单' },
                      { value: 'json', label: 'JSON' },
                    ] as ReadonlyArray<{
                      value: EditorMode
                      label: string
                      icon?: ReactNode
                      disabled?: boolean
                    }>
                  ).map(option => (
                    <M3eButtonSegment
                      key={option.value}
                      value={option.value}
                      checked={option.value === mode}
                      disabled={option.disabled}
                      onBeforeInput={e => e.preventDefault()}
                      onClick={() => {
                        if (option.disabled) return
                        if (option.value !== mode) {
                          handleModeChange(option.value)
                        }
                      }}
                    >
                      {option.icon ? <span slot="icon">{option.icon}</span> : null}
                      {option.label}
                    </M3eButtonSegment>
                  ))}
                </M3eSegmentedButton>

                <M3eButton
                  variant="tonal"
                  size="small"
                  type="button"
                  disabled={loading || saving}
                  data-tone="neutral"
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || loading || saving) return
                    void ensureSavedThen(() => setShowDebugModal(true))
                  }}
                >
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="bug" size={15} />}
                  </span>
                  调试
                </M3eButton>

                {loginCapable && (
                  <M3eButton
                    variant="tonal"
                    size="small"
                    type="button"
                    disabled={loading || saving}
                    className="m3-btn m3-btn-sm"
                    onClick={e => {
                      if (e.defaultPrevented || loading || saving) return
                      void ensureSavedThen(() => {
                        if (selected) onOpenLogin?.(selected)
                      })
                    }}
                  >
                    <span slot="icon" className="m3-slot-icon">
                      {<Icon name="key" size={15} />}
                    </span>
                    登录
                  </M3eButton>
                )}

                <M3eButton
                  variant="filled"
                  size="small"
                  type="button"
                  loading={saving}
                  disabled={loading}
                  className="m3-btn m3-btn-sm"
                  onClick={e => {
                    if (e.defaultPrevented || loading || saving) return
                    void save()
                  }}
                >
                  <M3eLoadingIndicator slot="loading-indicator" />
                  <span slot="icon" className="m3-slot-icon">
                    {<Icon name="save" size={15} />}
                  </span>
                  保存
                </M3eButton>
              </div>
            </div>

            {status && (
              <div
                className={['m3-card', 'm3-alert-card', 'm3-alert-' + (status.isError ? 'error' : 'success')]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div
                  role={String(status.isError ? 'error' : 'success') === 'error' ? 'alert' : 'status'}
                  className="m3-alert"
                >
                  <div className="m3-alert-body">
                    <div className="m3-alert-content">{status.message}</div>
                  </div>
                </div>
              </div>
            )}

            {loading ? (
              <div className="m3-muted m3-body-sm" style={{ padding: '40px 0', textAlign: 'center' }}>
                加载书源中…
              </div>
            ) : mode === 'form' && sourceObj ? (
              <div className="m3-stack m3-gap-3-5">
                {/* 元开关条（对齐 Android BookSourceEditActivity 顶部） */}
                <div className="m3-source-meta-bar">
                  <div className="m3-source-switches">
                    <label className="m3-control-label">
                      <M3eSwitch
                        checked={enabledFlag}
                        onBeforeInput={e => e.preventDefault()}
                        aria-label="启用"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          updateObject(patchTopLevelValue(sourceObj, 'enabled', !enabledFlag))
                        }}
                      />
                      <span>{'启用'}</span>
                    </label>
                    <label className="m3-control-label">
                      <M3eSwitch
                        checked={exploreFlag}
                        onBeforeInput={e => e.preventDefault()}
                        aria-label="发现"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          updateObject(patchTopLevelValue(sourceObj, 'enabledExplore', !exploreFlag))
                        }}
                      />
                      <span>{'发现'}</span>
                    </label>
                    <label className="m3-control-label">
                      <M3eSwitch
                        checked={cookieJarFlag}
                        onBeforeInput={e => e.preventDefault()}
                        aria-label="CookieJar"
                        onClick={e => {
                          if (e.defaultPrevented) return
                          updateObject(patchTopLevelValue(sourceObj, 'enabledCookieJar', !cookieJarFlag))
                        }}
                      />
                      <span>{'CookieJar'}</span>
                    </label>
                  </div>
                  <div className="m3-source-type-select">
                    <M3eDropdown
                      value={sourceTypeVal}
                      aria-label="书源类型"
                      className="m3-select-inner"
                      style={{ width: '100%', '--md-sys-density-scale': '-2' } as CSSProperties}
                      onChange={e => {
                        const value = (e.currentTarget as M3eDropdownElement).value
                        const nextValue = typeof value === 'string' ? value : ''
                        if (nextValue !== sourceTypeVal) {
                          const num = Number.parseInt(nextValue, 10)
                          updateObject(
                            patchTopLevelValue(sourceObj, 'bookSourceType', Number.isFinite(num) ? num : 0),
                          )
                        }
                      }}
                    >
                      {(
                        SOURCE_TYPE_OPTIONS as Array<{ value: string; label: string; disabled?: boolean }>
                      ).map(opt => (
                        <M3eOption key={opt.value} value={opt.value} disabled={opt.disabled}>
                          {opt.label}
                        </M3eOption>
                      ))}
                    </M3eDropdown>
                  </div>
                </div>

                {/* 6 个规则分栏（对齐 Android） */}
                <div className="m3-tabs-wrap">
                  <M3eTabs className="m3-tabs" variant="secondary" stretch={false}>
                    {(
                      SOURCE_TABS.map(tab => {
                        const filled = countTabFilled(sourceObj, tab)
                        return {
                          value: tab.id,
                          label: filled > 0 ? `${tab.label} (${filled})` : tab.label,
                        }
                      }) as ReadonlyArray<{ value: string; label: string; icon?: ReactNode; badge?: number }>
                    ).map(tabItem => (
                      <M3eTab
                        key={tabItem.value}
                        selected={tabItem.value === activeTab}
                        onClick={() => {
                          if (tabItem.value !== activeTab) {
                            setActiveTab(tabItem.value as SourceTabId)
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
                          <span className="m3-tab-badge">{tabItem.badge > 99 ? '99+' : tabItem.badge}</span>
                        ) : null}
                      </M3eTab>
                    ))}
                  </M3eTabs>
                </div>

                {/* 当前分栏：常用字段 */}
                <div className="m3-source-field-grid">{primaryFields.map(renderField)}</div>

                {/* 当前分栏：高级字段折叠区 */}
                {advancedFields.length > 0 && (
                  <div className="m3-source-advanced">
                    <button
                      type="button"
                      className="m3-source-advanced-toggle"
                      aria-expanded={isAdvancedOpen}
                      onClick={() =>
                        setAdvancedOpen(prev => ({ ...prev, [currentTabSpec.id]: !prev[currentTabSpec.id] }))
                      }
                    >
                      <Icon name={isAdvancedOpen ? 'chevronDown' : 'chevronRight'} size={16} />
                      <span>
                        高级字段 ({advancedFilledCount}/{advancedFields.length})
                      </span>
                    </button>
                    {isAdvancedOpen && (
                      <div className="m3-source-field-grid" style={{ marginTop: 12 }}>
                        {advancedFields.map(renderField)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* 原始 JSON 源码模式 */
              <div className="m3-stack m3-gap-2">
                <div className="m3-between m3-wrap m3-gap-2">
                  <div className="m3-row-wrap m3-gap-1-5">
                    {parsed.error ? (
                      <span className="m3-tag m3-tag-tonal m3-tag-error m3-tag-xs">
                        <span className="m3-tag-label">JSON 语法错误</span>
                      </span>
                    ) : (
                      <span className="m3-tag m3-tag-tonal m3-tag-success m3-tag-xs">
                        <span className="m3-tag-label">JSON 有效</span>
                      </span>
                    )}
                    <span className="m3-body-xs m3-muted m3-mono">{rawText.length} 字符</span>
                  </div>
                  <div className="m3-row m3-gap-1-5">
                    <M3eButton
                      variant="text"
                      size="extra-small"
                      type="button"
                      data-tone="neutral"
                      className="m3-btn m3-btn-xs"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        setJsonWrap(v => !v)
                      }}
                    >
                      {jsonWrap ? '关闭换行' : '自动换行'}
                    </M3eButton>
                    <M3eButton
                      variant="outlined"
                      size="extra-small"
                      type="button"
                      data-tone="neutral"
                      className="m3-btn m3-btn-xs"
                      onClick={e => {
                        if (e.defaultPrevented) return
                        const pretty = prettyPrintRawJson(rawText)
                        if (!pretty) {
                          toast.error(parsed.error || 'JSON 语法错误')
                          return
                        }
                        setRawText(pretty)
                        toast.success('已格式化')
                      }}
                    >
                      格式化
                    </M3eButton>
                  </div>
                </div>

                {parsed.error && (
                  <div className="m3-card m3-alert-card m3-alert-error">
                    <div role="alert" className="m3-alert">
                      <div className="m3-alert-body">
                        <div className="m3-alert-content">{parsed.error}</div>
                      </div>
                    </div>
                  </div>
                )}

                <textarea
                  aria-label={t('source.editorAria', '书源 JSON 编辑器')}
                  className="m3-code-area m3-code-area-json"
                  value={rawText}
                  spellCheck={false}
                  style={{ whiteSpace: jsonWrap ? 'pre-wrap' : 'pre' }}
                  onChange={e => {
                    setRawText(e.target.value)
                    setStatus(null)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Tab') {
                      e.preventDefault()
                      const el = e.currentTarget
                      const start = el.selectionStart
                      const end = el.selectionEnd
                      const next = rawText.slice(0, start) + '  ' + rawText.slice(end)
                      setRawText(next)
                      window.requestAnimationFrame(() => {
                        el.selectionStart = el.selectionEnd = start + 2
                      })
                    }
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </M3eCard>

      <CodeModal
        field={expandedField}
        value={expandedField ? readFieldValue(sourceObj, expandedField) : ''}
        readonly={Boolean(expandedField?.readonlyOnEdit && !isCreating)}
        onChange={nextVal => {
          if (!sourceObj || !expandedField) return
          updateObject(patchFieldValue(sourceObj, expandedField, nextVal))
        }}
        onClose={() => setExpandedField(null)}
      />

      <SourceDebugModal
        open={showDebugModal}
        sourceId={selected?.id ?? record?.id ?? null}
        sourceName={currentName}
        defaultKeyword={checkKeyWordVal}
        hasExplore={hasExploreRule}
        onClose={() => setShowDebugModal(false)}
        onApplied={onSaved}
      />

      <SourceVariableModal
        open={showVariableModal}
        sourceId={selected?.id ?? record?.id ?? null}
        sourceName={currentName}
        fallbackComment={variableCommentVal}
        onClose={() => setShowVariableModal(false)}
      />
    </>
  )
}
